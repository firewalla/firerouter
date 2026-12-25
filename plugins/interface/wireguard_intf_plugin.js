/*    Copyright 2020-2026 Firewalla Inc.
 *
 *    This program is free software: you can redistribute it and/or modify
 *    it under the terms of the GNU Affero General Public License, version 3,
 *    as published by the Free Software Foundation.
 *
 *    This program is distributed in the hope that it will be useful,
 *    but WITHOUT ANY WARRANTY; without even the implied warranty of
 *    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 *    GNU Affero General Public License for more details.
 *
 *    You should have received a copy of the GNU Affero General Public License
 *    along with this program.  If not, see <http://www.gnu.org/licenses/>.
 */

'use strict';

const InterfaceBasePlugin = require('./intf_base_plugin.js');

const { exec, execFile } = require('child-process-promise');
const r = require('../../util/firerouter.js');
const fs = require('fs');
const _ = require('lodash');
const routing = require('../../util/routing.js');
const util = require('../../util/util.js');
const { lastLine } = util;
const {Address4, Address6} = require('ip-address');
const pl = require('../plugin_loader.js');
const event = require('../../core/event.js');
const rclient = require('../../util/redis_manager.js').getPrimaryDBRedisClient();

const bindIntfRulePriority = 5999;

const Promise = require('bluebird');
Promise.promisifyAll(fs);

class WireguardInterfacePlugin extends InterfaceBasePlugin {

  constructor(name) {
    super(name);
    this.wireguardType = "wireguard";
    this.iptablesChainName = "FR_WIREGUARD";
    this.wgCmd = "wg";
  }

  static async preparePlugin() {
    await execFile("sudo", ["modprobe", "wireguard"]);
    await execFile("mkdir", ["-p", `${r.getUserConfigFolder()}/wireguard`]);
  }

  isFlushNeeded(newConfig) {
    if (this._isRebindOnly(newConfig))
      return false;
    if (this.name === "wg_ap") {
      const c1 = _.pick(this.networkConfig, Object.keys(this.networkConfig).filter(k => k !== "peers" && k !== "extra"));
      const c2 = _.pick(newConfig, Object.keys(newConfig).filter(k => k !== "peers" && k !== "extra"));
      return !_.isEqual(c1, c2);
    }
    return true;
  }

  async flush() {
    delete this._appliedConfig;
    await super.flush();
    await execFile("sudo", ["ip", "link", "set", this.name, "down"]).catch((err) => {});
    await execFile("sudo", ["ip", "link", "del", "dev", this.name]).catch((err) => {});
    await fs.unlinkAsync(this._getInterfaceConfPath()).catch((err) => {});
    const listenPort = this._getListenPort();
    if (listenPort !== null) {
      await exec(util.wrapIptables(`sudo iptables -w -D ${this.iptablesChainName} -p udp --dport ${listenPort} -j ACCEPT`)).catch((err) => {});
      await exec(util.wrapIptables(`sudo ip6tables -w -D ${this.iptablesChainName} -p udp --dport ${listenPort} -j ACCEPT`)).catch((err) => {});
      await exec(util.wrapIptables(`sudo iptables -w -t nat -D ${this.iptablesChainName} -p udp --dport ${listenPort} -j ACCEPT`)).catch((err) => {});
      await exec(util.wrapIptables(`sudo ip6tables -w -t nat -D ${this.iptablesChainName} -p udp --dport ${listenPort} -j ACCEPT`)).catch((err) => {});
    }
    await this._resetBindIntfRule().catch((err) => {});
    this._disposeAutomata();
  }

  // the WAN the tunnel's own packets go out of: the configured bindIntf, else the active WAN, else the primary one
  _getBindIntf() {
    if (_.has(this.networkConfig, "bindIntf"))
      return this.networkConfig.bindIntf || null;
    const routingPlugin = pl.getPluginInstance("routing", "global");
    if (!routingPlugin)
      return null;
    this.subscribeChangeFrom(routingPlugin);
    const wanIntfPlugins = routingPlugin.getActiveWANPlugins();
    if (_.isArray(wanIntfPlugins) && !_.isEmpty(wanIntfPlugins))
      return wanIntfPlugins[0].name;
    const wanIntfPlugin = routingPlugin.getPrimaryWANPlugin();
    return (wanIntfPlugin && wanIntfPlugin.name) || null;
  }

  // add specific routing for wireguard outgoing packets, a rule left by a previous bind has to be reset first
  async _bindToWAN(rtid) {
    const bindIntf = this._getBindIntf();
    if (bindIntf) {
      this.log.info(`${this.wireguardType} ${this.name} will bind to WAN ${bindIntf}`);
      await routing.createPolicyRoutingRule("all", "lo", `${bindIntf}_default`, bindIntfRulePriority, `${rtid}/${routing.MASK_REG}`, 4).catch((err) => { });
      await routing.createPolicyRoutingRule("all", "lo", `${bindIntf}_default`, bindIntfRulePriority, `${rtid}/${routing.MASK_REG}`, 6).catch((err) => { });
    }
    // if bindIntf is null, no need to bind it to any wan interface
    this._bindIntf = bindIntf;
  }

  // a reapply only because routing changed, e.g. a WAN was added or switched, needs nothing but the bind rule: the tunnel keeps
  // its interface, peers and clients. The mesh automata of an autonomous interface was started with the bind and is rebuilt
  _isRebindOnly(newConfig) {
    return Boolean(this._appliedConfig) && _.isEqual(this._appliedConfig, newConfig) && !_.has(newConfig, "bindIntf") && !newConfig.autonomous;
  }

  async apply() {
    if (this._isRebindOnly(this.networkConfig) && await this.isInterfacePresent()) {
      const bindIntf = this._getBindIntf();
      if (bindIntf !== this._bindIntf) {
        await this._resetBindIntfRule().catch((err) => {});
        await this._bindToWAN(await routing.createCustomizedRoutingTable(`${this.name}_local`));
      }
      return;
    }
    delete this._appliedConfig;
    await super.apply();
    this._appliedConfig = JSON.parse(JSON.stringify(this.networkConfig));
  }

  _disposeAutomata() {
    if (this._automata) {
      this._automata.stop();
      delete this._automata;
    }
  }

  async _resetBindIntfRule() {
    const bindIntf = this._bindIntf;
    const rtid = await routing.createCustomizedRoutingTable(`${this.name}_local`);
    if(bindIntf) {
      await routing.removePolicyRoutingRule("all", "lo", `${bindIntf}_default`, bindIntfRulePriority, `${rtid}/${routing.MASK_REG}`, 4).catch((err) => {});
      await routing.removePolicyRoutingRule("all", "lo", `${bindIntf}_default`, bindIntfRulePriority, `${rtid}/${routing.MASK_REG}`, 6).catch((err) => {});
    }
    this._bindIntf = null;
  }

  _getInterfaceConfPath() {
    return `${r.getUserConfigFolder()}/${this.wireguardType}/${this.name}.conf`;
  }

  // listenPort has historically arrived as a string as well as a number. setup and cleanup both go
  // through this, otherwise a port accepted when the interface was created would be missed when its
  // rules are torn down
  _getListenPort() {
    return util.toBoundedInt(this.networkConfig.listenPort, 1, 65535);
  }

  getDefaultMTU() {
    //  The overhead of WireGuard breaks down as follows:
    // - 20-byte IPv4 header or 40 byte IPv6 header
    // - 8-byte UDP header
    // - 4-byte type
    // - 4-byte key index
    // - 8-byte nonce
    // - 16-byte authentication tag
    // in case of pppoe + ipv6, it will be 1492 - 40 - 8 - 4 - 4 - 8 - 16 = 1412
    return 1412;
  }

  _addObfuscationOptions(entries, networkConfig) {
    // for wireguard, no obfuscation options
    return;
  }


  async createInterface() {
    await execFile("sudo", ["ip", "link", "add", "dev", this.name, "type", this.wireguardType]).catch((err) => {});
    if (!this.networkConfig.privateKey)
      this.fatal(`Private key is not specified for Wireguard interface ${this.name}`);
    // [Interface] section
    const entries = ["[Interface]"];
    entries.push(`PrivateKey = ${this.networkConfig.privateKey}`);
    const listenPort = this._getListenPort();
    if (listenPort !== null) {
      entries.push(`ListenPort = ${listenPort}`);
      if (this.networkConfig.enabled && this.networkConfig.allowOnFirewall !== false) {
        await exec(util.wrapIptables(`sudo iptables -w -A ${this.iptablesChainName} -p udp --dport ${listenPort} -j ACCEPT`)).catch((err) => {});
        await exec(util.wrapIptables(`sudo ip6tables -w -A ${this.iptablesChainName} -p udp --dport ${listenPort} -j ACCEPT`)).catch((err) => {});
        await exec(util.wrapIptables(`sudo iptables -w -t nat -A ${this.iptablesChainName} -p udp --dport ${listenPort} -j ACCEPT`)).catch((err) => {});
        await exec(util.wrapIptables(`sudo ip6tables -w -t nat -A ${this.iptablesChainName} -p udp --dport ${listenPort} -j ACCEPT`)).catch((err) => {});
      }
    }
    // for amneziawg, add obfuscation options
    this._addObfuscationOptions(entries, this.networkConfig);

    // add FwMark option in [Interface] config for WAN selection
    const rtid = await routing.createCustomizedRoutingTable(`${this.name}_local`);
    entries.push(`FwMark = ${rtid}`)
    entries.push('\n');

    if (_.isArray(this.networkConfig.peers)) {
      // [Peer] section
      for (const peer of this.networkConfig.peers) {
        if (!peer.publicKey)
          this.fatal(`publicKey of peer in Wireguard interface ${this.name} is not specified`);
        entries.push("[Peer]");
        entries.push(`PublicKey = ${peer.publicKey}`);
        if (peer.presharedKey)
          entries.push(`PresharedKey = ${peer.presharedKey}`);
        let endpoint = peer.endpoint;
        if (peer.fqdnEndpoint) // fqdnEndpoint overrides endpoint
          endpoint = peer.fqdnEndpoint;
        if (endpoint) {
          const host = endpoint.substring(0, endpoint.lastIndexOf(':'));
          // do not set Endpoint with domain, dns may be unavailable at the moment, causing ${this.wgCmd} setconf return error, domain will be resolved later in automata
          if ((host.startsWith('[') && host.endsWith(']') && new Address6(host.substring(1, host.length - 1)).isValid()) || new Address4(host).isValid())
            entries.push(`Endpoint = ${endpoint}`);
        }
        const allowedIPs = [];
        if (_.isArray(peer.allowedIPs) && !_.isEmpty(peer.allowedIPs))
          Array.prototype.push.apply(allowedIPs, peer.allowedIPs);
        if (peer.asDefaultRoute)
          allowedIPs.push("0.0.0.0/0");
        if (!_.isEmpty(allowedIPs))
          entries.push(`AllowedIPs = ${allowedIPs.join(", ")}`);
        if (peer.persistentKeepalive)
          entries.push(`PersistentKeepalive = ${peer.persistentKeepalive}`);
        entries.push('\n');
      }
    }
    await fs.writeFileAsync(this._getInterfaceConfPath(), entries.join('\n'), {encoding: 'utf8'});
    // a special handling for wg_ap interface to avoid disrupting existing peer sessions
    await execFile("sudo", [this.wgCmd, this.name === "wg_ap" ? "syncconf" : "setconf", this.name, this._getInterfaceConfPath()]).catch(err => {
      throw new Error(`Failed to set config on ${this.name}, exit code ${err.code}`);
    });
    return true;
  }

  // normalize allowedIPs CIDR to the network address
  _normalizeAllowedIpForRoute(allowedIP) {
    const v4 = new Address4(allowedIP);
    if (v4.isValid()) {
      const net = v4.startAddress();
      return `${net.correctForm()}/${v4.subnetMask}`;
    }
    const v6 = new Address6(allowedIP);
    if (v6.isValid()) {
      const net = v6.startAddress();
      return `${net.correctForm()}/${v6.subnetMask}`;
    }
    return allowedIP;
  }

  async changeRoutingTables() {
    await super.changeRoutingTables();
    const rtid = await routing.createCustomizedRoutingTable(`${this.name}_local`);
    const v4Subnets = this.networkConfig.ipv4s ? this.networkConfig.ipv4s.map(addr => new Address4(addr)) : [new Address4(this.networkConfig.ipv4)];
    let v6Subnets = [];
    if (this.networkConfig.ipv6) {
      const ipv6 = this.networkConfig.ipv6;
      v6Subnets.push(...(_.isArray(ipv6) ? ipv6.map(addr => new Address6(addr)) : [new Address6(ipv6)]));
    }
    if (_.isArray(this.networkConfig.peers)) {
      for (const peer of this.networkConfig.peers) {
        if (peer.allowedIPs) {
          for (const allowedIP of peer.allowedIPs) {
            const routeCidr = this._normalizeAllowedIpForRoute(allowedIP);
            const af = new Address4(routeCidr).isValid() ? 4 : 6;
            // no need to add allowed IP that is in wg interface's cidr, this can reduce cost of executing ip route commands since most peers are in the same IP range
            if ((af == 4 && v4Subnets.some(subnet => new Address4(routeCidr).isInSubnet(subnet))) || (af == 6 && v6Subnets.some(subnet => new Address6(routeCidr).isInSubnet(subnet))))
              continue;
            // route for allowed IP has a lower priority, in case there are conflicts between allowedIPs and other LAN IPs
            await routing.addRouteToTable(routeCidr, null, this.name, "main", rtid, af).catch((err) => {});
            if (this.isLAN()) {
              // add peer networks to wan_routable and lan_routable
              await routing.addRouteToTable(routeCidr, null, this.name, routing.RT_LAN_ROUTABLE, rtid, af).catch((err) => {});
              await routing.addRouteToTable(routeCidr, null, this.name, routing.RT_WAN_ROUTABLE, rtid, af).catch((err) => {});
            }
            if (this.isWAN()) {
              // add peer networks to interface default routing table
              await routing.addRouteToTable(routeCidr, null, this.name, `${this.name}_default`, rtid, af).catch((err) => {});
            }
          }
        }
        if (peer.asDefaultRoute)
          await routing.addRouteToTable("default", null, this.name, `${this.name}_default`, rtid, 4).catch((err) => {});
      }
    }

    await this._resetBindIntfRule().catch((err) => {});
    await this._bindToWAN(rtid);

    if (this.networkConfig.autonomous) {
      const WG_KEY_RE = /^[A-Za-z0-9+/]{43}=$/;
      if (!WG_KEY_RE.test(this.networkConfig.privateKey)) {
        this.log.error('Invalid WireGuard private key format');
      } else {
        const pubKey = await exec(`echo ${this.networkConfig.privateKey} | ${this.wgCmd} pubkey`).then(result => result.stdout.trim()).catch((err) => {
          this.log.error(`Failed to parse private key to public key`);
          return null;
        })
        if (pubKey) {
          this._disposeAutomata();
          this._automata = new WireguardMeshAutomata(this.name, pubKey, this.networkConfig, {
            wgCmd: this.wgCmd,
            wireguardType: this.wireguardType,
            bindIntf: this._bindIntf,
          });
          this._automata.start();
        }
      }
    }
  }

  isDefaultRoute(cidr) {
    let addr = new Address4(cidr);
    if (addr.isValid() && addr.subnetMask == 0) {
      return true;
    } else {
      addr = new Address6(cidr);
      if (addr.isValid() && addr.subnetMask == 0)
        return true;
    }
    return false;
  }

  isWAN() {
    if (super.isWAN())
      return true;
    if (_.isArray(this.networkConfig.peers)) {
      for (const peer of this.networkConfig.peers) {
        if (peer.asDefaultRoute) {
          return true;
        }
      }
    }
    return false;
  }

  async getRoutableSubnets() {
    const routableSubnets = [];
    if (_.isArray(this.networkConfig.peers)) {
      for (const peer of this.networkConfig.peers) {
        if (_.isArray(peer.allowedIPs)) {
          for (const cidr of peer.allowedIPs) {
            routableSubnets.push(cidr);
          }
        }
        if (peer.asDefaultRoute)
          routableSubnets.push("0.0.0.0/0");
      }
    }
    return _.uniq(routableSubnets);
  }

  async state() {
    const state = await super.state();
    if (!state.mac)
      state.mac = "02:01:22:22:22:22";
    if (this.networkConfig.autonomous && this._automata) {
      state.autonomy = {
        peerInfo: this._automata.getPeerInfo()
      };
    }
    return state;
  }

  hasHardwareAddress() {
    return false;
  }

  onEvent(e) {
    super.onEvent(e);
    const eventType = event.getEventType(e);
    if (eventType === event.EVENT_WAN_SWITCHED) {
      this._reapplyNeeded = true;
      pl.scheduleReapply();
    }
  }
}

module.exports = WireguardInterfacePlugin;

const dgram = require('dgram');

const CTRLMessages = {
  PEER_ENDPOINT_INFO: "msg:peer_endpoint_info",
  ROUTE_REQUEST: "msg:route_request",
  ROUTE_DECISION: "msg:route_decision",
  INFO_REQUEST: "msg:info_request",
  INFO_RESPONSE: "msg:info_response",
  PEER_INFO_REQUEST: "msg:peer_info_request",
  PEER_INFO_RESPONSE: "msg:peer_info_response"
};
const LOCK_PEER_INFO = "lock_peer_info";
const AsyncLock = require('async-lock');
const lock = new AsyncLock();
const LRU = require('lru-cache');

const T0 = 150;
const T1 = 180;
const T2 = 225;

class WireguardMeshAutomata {
  constructor(intf, pubKey, config, options = {}) {
    // config should be the network config of the intf
    this.intf = intf;
    this.pubKey = pubKey;
    this.config = JSON.parse(JSON.stringify(config));
    // keyed by peer supplied public keys, no prototype so "__proto__" etc. are not taken as known peers
    this.peerInfo = Object.create(null);
    this.effectiveAllowedIPs = Object.create(null);
    this.dnsCache = new LRU({ maxAge: 300 * 1000 });
    this.domainZoneCache = new LRU({ maxAge: 3600 * 1000 });
    this.wireguardType = options.wireguardType || "wireguard";
    this.wgCmd = options.wgCmd || "wg";
    this.bindIntf = options.bindIntf || null;
    const ipv4 = this.config.ipv4;
    const cidr = new Address4(ipv4);
    for (const peer of this.config.peers) {
      const allowedIPs = peer.allowedIPs || [];
      if (peer.asDefaultRoute)
        allowedIPs.push("0.0.0.0/0");
      if (peer.fqdnEndpoint)
        peer.endpoint = peer.fqdnEndpoint;
      const origEndpoint = peer.endpoint;
      const peerIP = allowedIPs.find(ip => {
        const ip4 = new Address4(ip);
        return ip4.isValid() && ip4.isInSubnet(cidr);
      });
      this.peerInfo[peer.publicKey] = {
        origEndpoint: origEndpoint,
        useOrigEndpoint: true,
        peerIP: peerIP,
        allowedIPs : allowedIPs,
        router: null,
        connected: []
      };
      // effective allowed IPs is set to original allowed IPs at first
      this.effectiveAllowedIPs[peer.publicKey] = allowedIPs;
    }
    this.log = require('../../util/logger.js')(`WireguardMeshAutomata:${this.intf}`);
  }

  start() {
    this.socket = dgram.createSocket({
      type: "udp4",
      reuseAddr: true
    });
    this.socket.on('message', async (message, info) => {
      message = message.toString();
      try {
        const msg = JSON.parse(message);
        const from = msg.from;
        if (!from || !this.peerInfo[from]) {
          this.log.error(`Received message from an unknown peer ${from}, ignore`);
          return;
        }
        // 'from' is self declared, bind it to the tunnel address the packet actually came from,
        // otherwise any peer can submit endpoint and route info on behalf of any other peer
        const fromIP = this.peerInfo[from].peerIP && this.peerInfo[from].peerIP.split('/')[0];
        if (!fromIP || fromIP !== info.address) {
          this.log.error(`Peer ${from} does not match sender ${info.address}, ignore`);
          return;
        }
        switch (msg.type) {
          case CTRLMessages.PEER_ENDPOINT_INFO: {
            await lock.acquire(LOCK_PEER_INFO, async () => {
              await this.handlePeerEndpointInfoMsg(msg).catch((err) => {
                this.log.error(`Failed to handle peer endpoint info message`, err.message);
              });
            }).catch((err) => {});
            break;
          }
          case CTRLMessages.ROUTE_REQUEST: {
            await this.handleRouteRequestMsg(msg).catch((err) => {
              this.log.error(`Failed to handle route request message`, err.message);
            });
            break;
          }
          case CTRLMessages.ROUTE_DECISION: {
            await lock.acquire(LOCK_PEER_INFO, async () => {
              await this.handleRouteDecisionMsg(msg).catch((err) => {
                this.log.error(`Failed to handle route decision message`, err.message);
              });
            }).catch((err) => {});
            break;
          }
          case CTRLMessages.INFO_REQUEST: {
            await lock.acquire(LOCK_PEER_INFO, async () => {
              await this.handleInfoRequestMsg(msg, info).catch((err) => {
                this.log.error(`Failed to handle info request message`, err.message);
              });
            }).catch((err) => {});
            break;
          }
          case CTRLMessages.PEER_INFO_REQUEST: {
            await lock.acquire(LOCK_PEER_INFO, async () => {
              await this.handlePeerInfoRequestMsg(msg, info).catch((err) => {
                this.log.error(`Failed to handle peer info request message`, err.message);
              });
            }).catch((err) => {});
            break;
          }
          default:
            this.log.error(`Unknown message type ${msg.type} from peer ${from}, ignore`);
        }
      } catch (err) {
        this.log.error(`Failed to handle peer status msg from ${info.address}`, message, err.message);
      }
    });
    this.socket.on('error', (err) => {
      this.log.error(`Error occured on UDP socket, will create a new one`, err.message);
      setTimeout(() => {
        this.stop();
        this.start();
      }, 5000);
    })
    const ip = this.config.ipv4.split('/')[0];
    this.socket.bind(6666, ip);
    this._lastSendTs = 0;
    this.sendStatusInterval = setInterval(() => {
      this.sendPeerEndpointInfoMsg().catch((err) => {
        this.log.error(`Failed to send peer endpoint info message`, err.message);
      });
    }, 15000);
    this.reapplyInterval = setInterval(() => {
      lock.acquire(LOCK_PEER_INFO, async () => {
        await this.reapply().catch((err) => {
          this.log.error(`Failed to reapply peer info`, err.message);
        });
      }).catch((err) => {});
    }, 19000); // 15 and 19 are co-prime
  }

  stop() {
    if (this.reapplyInterval) {
      clearInterval(this.reapplyInterval);
      this.reapplyInterval = null;
    }
    if (this.sendStatusInterval) {
      clearInterval(this.sendStatusInterval);
      this.sendStatusInterval = null;
    }
    if (this.socket) {
      this.socket.close();
      this.socket = null;
    }
  }

  getPeerInfo() {
    return this.peerInfo;
  }

  isAnyPeerVPNIP(ip) {
    for (const pubKey of Object.keys(this.peerInfo)) {
      const info = this.peerInfo[pubKey];
      const peerIP = info.peerIP;
      if (peerIP) {
        const pip = peerIP.split('/')[0];
        if (ip === pip) {
          return true;
        }
      }
    }

    return false;
  }

  async handleInfoRequestMsg(msg, info) {
    try {
      const address = info.address;
      if (this.isAnyPeerVPNIP(address)) {
        // populate peer name for better readability at app side
        const name = await rclient.getAsync("groupName") || "";
        const model = await rclient.getAsync("model") || "";
        const type = CTRLMessages.INFO_RESPONSE;
        const data = JSON.stringify({name, model, type});

        this.socket.send(data, 6666, info.address);
      } else {
        this.log.warn("Not a valid vpn ip:", address, "ignore");
      }
    } catch (err) {
      this.log.error("Failed to handle info request message", err.message);
    }
  }

  async handlePeerInfoRequestMsg(msg, info) {
    try {
      const addr = info.address;
      const publicKey = msg.key;
      const peer = this.peerInfo[publicKey];
      if(peer) {
        const peerCopy = JSON.parse(JSON.stringify(peer));
        delete peerCopy.router;
        delete peerCopy.connected;
        delete peerCopy.asRouter;
        delete peerCopy.useOrigEndpoint;
        peerCopy.type = CTRLMessages.PEER_INFO_RESPONSE;
        peerCopy.from = this.pubKey;
        peerCopy.key = publicKey;
        const payload = JSON.stringify(peerCopy);
        this.socket.send(payload, 6666, addr);
      }
    } catch (err) {
      this.log.error("Failed to handle peer info request message", err.message);
    }
  }

  async sendPeerEndpointInfoMsg() {
    const dumpResult = await exec(`sudo ${this.wgCmd} show ${this.intf} dump | tail +2`).then(result => result.stdout.trim().split('\n')).catch((err) => {
      this.log.error(`Failed to dump ${this.wireguardType} peers on ${this.intf}`, err.message);
      return null;
    });
    const peers = {};
    const now = Date.now() / 1000;
    if (_.isArray(dumpResult)) {
      for (const line of dumpResult) {
        try {
          let [pubKey, psk, endpoint, allowedIPs, latestHandshake, rxBytes, txBytes, keepalive] = line.split('\t');
          latestHandshake = Number(latestHandshake);
          if (now - latestHandshake < T0) {
            if (endpoint) {
              if (endpoint.startsWith("[")) {
                // ipv6 address
                const v6 = endpoint.substring(1, endpoint.indexOf("]"));
                const port = Number(endpoint.substring(endpoint.indexOf("]") + 2));
                peers[pubKey] = { v6, port, ts6: latestHandshake };
              } else {
                // ipv4 address
                const v4 = endpoint.substring(0, endpoint.indexOf(":"));
                const port = Number(endpoint.substring(endpoint.indexOf(":") + 1));
                peers[pubKey] = { v4, port, ts4: latestHandshake };
              }
            }
          }
        } catch (err) {
          this.log.error(`Failed to parse dump result ${line}`, err.message);
        }
      }
    }
    const msg = {type: CTRLMessages.PEER_ENDPOINT_INFO, from: this.pubKey, asRouter: this.config.asRouter || false, peers};
    if (Object.keys(peers).length != 0 && (!_.isEqual(msg, this._lastSentMsg) || now - this._lastSendTs > 120)) { // do not send same peer status in 120 seconds
      const str = JSON.stringify(msg);
      this.log.debug("Send status message: ", str);
      for (const pubKey of Object.keys(this.peerInfo)) {
        const info = this.peerInfo[pubKey];
        const peerIP = info.peerIP;
        if (peerIP) {
          this.socket.send(str, 6666, peerIP.split('/')[0]);
        }
      }
      this._lastSentMsg = msg;
      this._lastSendTs = now;
    }
  }

  async handleRouteDecisionMsg(msg) {
    const { from, to, router } = msg;
    const toInfo = this.peerInfo[to];
    if (!toInfo) {
      this.log.error(`Unknown to peer in route decision message: ${to}`, msg);
      return;
    }
    const rInfo = this.peerInfo[router];
    if (!rInfo) {
      this.log.error(`Unknown router peer in route decision message: ${router}`, msg);
      return;
    }
    if (!rInfo.asRouter) {
      this.log.error(`Peer ${router} should not be used as a router, invalid route decision message: `, msg);
      return;
    }
    this.log.info(`Use peer ${router} as relay node for peer ${to} from route decision message`)
    toInfo.router = router; // do not enforce allowed IPs immediately, it will be enforced in periodical reapply
  }

  async handleRouteRequestMsg(msg) {
    const { from, to, router } = msg;
    if (router != this.pubKey) {
      this.log.error(`Straying route request message with wrong router`, msg);
      return;
    }
    if (!this.config.asRouter) {
      this.log.error(`'asRouter' is false, ignore route request message`, msg);
      return;
    }
    const toInfo = this.peerInfo[to];
    if (!toInfo) {
      this.log.error(`Unknown to peer in route request message: ${to}`, msg);
      return;
    }
    const peerIP = toInfo.peerIP;
    const routeDecisionMsg = { from: router, to: from, router: router, type: CTRLMessages.ROUTE_DECISION };
    if (peerIP)
      this.socket.send(JSON.stringify(routeDecisionMsg), 6666, peerIP.split('/')[0]);
  }

  async handlePeerEndpointInfoMsg(msg) {
    const peers = msg.peers || {};
    const asRouter = msg.asRouter || false;
    const now = Date.now() / 1000;
    const connectedPeers = [];
    for (const key of Object.keys(peers)) {
      if (!this.peerInfo[key])
        continue;
      // all of these come from a peer over the wire and end up on a wg command line,
      // keep anything that is not a real address or port out of peerInfo. store correctForm()
      // rather than the raw value: isValid() also accepts a prefix length, and keeping "1.2.3.4/24"
      // would later be formatted into an endpoint as "1.2.3.4/24:51820", which wg rejects
      const addr4 = new Address4(String(peers[key].v4 || ""));
      const addr6 = new Address6(String(peers[key].v6 || ""));
      const v4 = addr4.isValid() ? addr4.correctForm() : null;
      const v6 = addr6.isValid() ? addr6.correctForm() : null;
      const ts4 = Number(peers[key].ts4) || 0;
      const ts6 = Number(peers[key].ts6) || 0;
      const oldTs4 = this.peerInfo[key].ts4 || 0;
      const oldTs6 = this.peerInfo[key].ts6 || 0;
      const port = Number(peers[key].port);
      let connected = false;
      // update v4/v6 with latest handshake timestamp
      if (v4) {
        if (ts4 > oldTs4) {
          this.peerInfo[key].v4 = v4;
          this.peerInfo[key].ts4 = ts4;
          if (Number.isInteger(port) && port > 0 && port < 65536)
            this.peerInfo[key].port4 = port;
        }
        if (now - ts4 <= T1)
          connected = true;
      }
      if (v6) {
        if (ts6 > oldTs6) {
          this.peerInfo[key].v6 = v6;
          this.peerInfo[key].ts6 = ts6;
          if (Number.isInteger(port) && port > 0 && port < 65536)
            this.peerInfo[key].port6 = port;
        }
        if (now - ts6 <= T1)
          connected = true;
      }
      if (connected)
        connectedPeers.push(key);
    }
    const from = msg.from;
    this.peerInfo[from].connected = connectedPeers;
    this.peerInfo[from].asRouter = asRouter;
    this.log.debug("Current peer info: ", this.peerInfo);
  }

  async reapply() {
    let dnsAvailable = true;
    const dumpResult = await exec(`sudo ${this.wgCmd} show ${this.intf} dump | tail +2`).then(result => result.stdout.trim().split('\n')).catch((err) => {
      this.log.error(`Failed to dump ${this.wireguardType} peers on ${this.intf}`, err.message);
      return null;
    });

    const hasUsableIpv6DefaultRoute = (stdout) => {
      return stdout.trim().split('\n')
        .map(l => l.trim())
        .filter(Boolean)
        .some(line => !line.startsWith('unreachable'));
    }
    const now = Date.now() / 1000;
    let v6Supported = false;
    let bindIntf = this.config.bindIntf || this.bindIntf || null;
    if (bindIntf) {
      v6Supported = await execFile("ip", ["-6", "r", "show", "default", "table", `${bindIntf}_default`]).then(result => hasUsableIpv6DefaultRoute(result.stdout)).catch((err) => false);
    } else {
      v6Supported = await execFile("ip", ["-6", "r", "show", "default", "table", "global_default"]).then(result => hasUsableIpv6DefaultRoute(result.stdout)).catch((err) => false);
    }
    const t0Peers = [];
    const t1Peers = [];
    const t2Peers = [];
    if (_.isArray(dumpResult)) {
      for (const line of dumpResult) {
        try {
          let [pubKey, psk, endpoint, allowedIPs, latestHandshake, rxBytes, txBytes, keepalive] = line.split('\t');
          latestHandshake = Number(latestHandshake);
          const info = this.peerInfo[pubKey];
          if (!info)
            continue;
          info.endpoint = endpoint;
          if (now - latestHandshake <= T0)
            t0Peers.push(pubKey);
          else {
            if (now - latestHandshake > T1)
              t1Peers.push(pubKey);
            if (now - latestHandshake > T2)
              t2Peers.push(pubKey);
          }
        } catch (err) {
          this.log.error(`Failed to parse dump result ${line}`, err.message);
        }
      }

      // peers in t0Peers are considered as connected, no need to relay this peer
      for (const pubKey of t0Peers) {
        const info = this.peerInfo[pubKey];
        if (info.router) {
          this.log.info(`Peer ${pubKey} is connected, unset relay node ${info.router}`);
          info.router = null;
        }
      }
      
      // check 'router' of each peer is still valid
      for (const pubKey of Object.keys(this.peerInfo)) {
        const info = this.peerInfo[pubKey];
        if (info.router) {
          // peers in t1Peers are considered as disconnected, these peers can not be used as relay node
          if (t1Peers.includes(info.router)) {
            this.log.info(`Peer ${info.router} is not connected, unset it as relay node for peer ${pubKey}`);
            info.router = null;
            continue;
          }
          const rinfo = this.peerInfo[info.router];
          if (rinfo) {
            // if relay node is no longer connected to this peer, unset 'router in this peer
            if (!rinfo.connected.includes(pubKey)) {
              this.log.info(`Peer ${info.router} is not connected to peer ${pubKey}, unset it as relay node`);
              info.router = null;
              continue;
            }
            if (!rinfo.asRouter) {
              this.log.info(`Peer ${info.router} does not want to be used as router, unset it as relay node of peer ${pubKey}`);
              info.router = null;
            }
          }
        }
      }
      // learn endpoint from other connected peers
      for (const pubKey of t1Peers) {
        // change endpoint to something that is learnt from another peer
        const info = this.peerInfo[pubKey];
        const origEndpoint = info.origEndpoint;
        const ts4 = info.ts4 || 0;
        const ts6 = info.ts6 || 0;
        let endpointSet = false;
        if (info) {
          // do not change peer endpoint if handshake ts is earlier than local latest-handshake
          if (v6Supported && info.v6 && ts6 > now - T1 && info.port6) {
            const endpoint = `[${info.v6}]:${info.port6}`;
            // round robin between original endpoint and learnt endpoint, 
            // so if connection cannot be established using learnt endpoint, it will try original endpoint next time, and vice versa
            if (info.useOrigEndpoint) {
              if (endpoint != info.endpoint) {
                this.log.info(`Changing peer ${pubKey} endpoint to ${endpoint}`);
                await execFile("sudo", [this.wgCmd, "set", this.intf, "peer", pubKey, "endpoint", endpoint]).catch((err) => {});
              }
              endpointSet = true;
              info.useOrigEndpoint = false;
            }
          } else {
            if (info.v4 && ts4 > now - T1 && info.port4) {
              const endpoint = `${info.v4}:${info.port4}`;
              if (info.useOrigEndpoint) {
                if (endpoint != info.endpoint) {
                  this.log.info(`Changing peer ${pubKey} endpoint to ${endpoint}`);
                  await execFile("sudo", [this.wgCmd, "set", this.intf, "peer", pubKey, "endpoint", endpoint]).catch((err) => {});
                }
                endpointSet = true;
                info.useOrigEndpoint = false;
              }
            }
          }
        }
        if (!endpointSet)
          info.useOrigEndpoint = true;
        if (!endpointSet && dnsAvailable && origEndpoint) {
          // set resolved original endpoint to peer, in case dns result is changed, it will resolve to updated IP
          const resolvedEndpoint = await this.resolveEndpoint(origEndpoint, v6Supported).catch((err) => null);
          if (!resolvedEndpoint)
            dnsAvailable = false;
          else {
            if (resolvedEndpoint != info.endpoint) {
              this.log.info(`Set peer ${pubKey} endpoint to original value ${resolvedEndpoint}`);
              await execFile("sudo", [this.wgCmd, "set", this.intf, "peer", pubKey, "endpoint", resolvedEndpoint]).catch((err) => {});
            }
          }
        }
      }

      // peers in t2Peers are disconnected for a longer time, need to find a relay node if 'router' is not set yet
      for (const pubKey of t2Peers) {
        const info = this.peerInfo[pubKey];
        // the peer with smaller public key in alphabetic order initiates the relay request
        if (this.pubKey < pubKey && !info.router) {
          const routerPeer = t0Peers.find(k => this.peerInfo[k] && this.peerInfo[k].asRouter && this.peerInfo[k].connected.includes(pubKey));
          if (!routerPeer)
            this.log.errorRateLimited(300000, `Cannot find a relay node for peer ${pubKey}`);
          else {
            info.router = routerPeer;
            this.log.info(`Use peer ${routerPeer} as relay node for peer ${pubKey}`);
          }
        }
      }
      
      // calculate and enforce allowed IPs on peers based on original allowed IPs and router
      await this.enforceAllowedIPsAndSendRouteReqMsg().catch((err) => {});
    }
  }

  async enforceAllowedIPsAndSendRouteReqMsg() {
    const effectiveAllowedIPs = Object.create(null);
    const routeReqMsg = [];
    for (const pubKey of Object.keys(this.peerInfo)) {
      if (!effectiveAllowedIPs[pubKey])
        effectiveAllowedIPs[pubKey] = [];
      const info = this.peerInfo[pubKey];
      if (!info.router) {
        Array.prototype.push.apply(effectiveAllowedIPs[pubKey], info.allowedIPs);
      } else {
        if (!effectiveAllowedIPs[info.router])
          effectiveAllowedIPs[info.router] = [];
        Array.prototype.push.apply(effectiveAllowedIPs[info.router], info.allowedIPs);
        if (this.pubKey < pubKey) {
          routeReqMsg.push({from: this.pubKey, to: pubKey, router: info.router, type: CTRLMessages.ROUTE_REQUEST});
        }
      }
    }
    for (const pubKey of Object.keys(this.peerInfo)) {
      const allowedIPs = effectiveAllowedIPs[pubKey].sort();
      const previousAllowedIPs = this.effectiveAllowedIPs[pubKey].sort();
      if (!_.isEqual(allowedIPs, previousAllowedIPs)) {
        const str = `"${allowedIPs.join(",")}"`;
        this.log.info(`Setting allowed IPs of ${pubKey} to ${str}`);
        // argv, matching the endpoint calls above. wg setconf already rejects a malformed key or
        // cidr before this runs, so this is consistency rather than a live hole
        await execFile("sudo", [this.wgCmd, "set", this.intf, "peer", pubKey, "allowed-ips", allowedIPs.join(",")]).catch((err) => {});
      }
    }
    this.effectiveAllowedIPs = effectiveAllowedIPs;
    for (const msg of routeReqMsg) {
      const peerIP = this.peerInfo[msg.router].peerIP;
      if (peerIP) {
        this.socket.send(JSON.stringify(msg), 6666, peerIP.split('/')[0]);
      }
    }
  }

  async getZone(host) {
    let zone = this.domainZoneCache.peek(host);
    if (zone)
      return zone;
    // the reply is remote supplied and is used as a command argument below, so pass names as argv
    // and pick the field apart in js instead of piping through a shell
    // +answer covers zone apex; +authority covers hostnames under the zone
    const soa = await execFile("dig", ["+time=3", "+tries=2", "+noall", "+answer", "+authority", "SOA", host]).then(result => result.stdout).catch((err) => null);
    if (soa) {
      const line = lastLine(soa);
      if (line)
        zone = line.split(/\s+/)[0];
    }
    // dig leaves backtick, '|' and '&' unescaped in presentation format, do not trust the name
    if (zone && !util.isValidDNSName(zone))
      zone = null;
    if (zone)
      this.domainZoneCache.set(host, zone);
    return zone;
  }

  async resolveEndpoint(endpoint, v6Supported) {
    const host = endpoint.substring(0, endpoint.lastIndexOf(':'));
    // plain IP address, no need to resolve
    if ((host.startsWith('[') && host.endsWith(']') && new Address6(host.substring(1, host.length - 1)).isValid()) || new Address4(host).isValid())
      return endpoint;
    // host comes from the peer's configured endpoint and is a dig operand in every lookup below,
    // so it is checked before the first one rather than relying on execFile alone
    if (!util.isValidDNSName(host)) {
      this.log.error(`Invalid endpoint host on ${this.intf}, will not resolve`, host);
      return null;
    }
    const port = endpoint.substring(endpoint.lastIndexOf(':') + 1);
    const zone = await this.getZone(host);
    let authServers = null;
    // try to use authoritative DNS server if possible
    if (zone)
      // NS targets are remote supplied too and become command arguments below, keep only plain names
      authServers = await execFile("dig", ["+time=3", "+tries=2", "+short", "NS", zone])
        .then(result => result.stdout.trim().split('\n')
          .map(line => line.trim())
          .filter(line => !line.startsWith(";;") && util.isValidDNSName(line.trim()))
        ).catch((err) => null);
    if (v6Supported) {
      let v6Addr = this.dnsCache.peek(`v6::${host}`); // peek will not update last used timestamp in LRU
      if (v6Addr) {
        return `[${v6Addr}]:${port}`;
      }
      if (_.isEmpty(authServers))
        v6Addr = await execFile("dig", ["AAAA", "+short", "+time=2", "+tries=2", host]).then((result) => lastLine(result.stdout)).catch((err) => null);
      else
        v6Addr = await Promise.any(authServers.map(async (server) => execFile("dig", ["AAAA", `@${server}`, "+short", "+time=2", "+tries=2", host]).then((result) => lastLine(result.stdout)))).catch((err) => null);
      if (v6Addr && new Address6(v6Addr).isValid()) {
        this.dnsCache.set(`v6::${host}`, v6Addr);
        return `[${v6Addr}]:${port}`;
      }
    }
    let v4Addr = this.dnsCache.peek(`v4::${host}`);
    if (v4Addr)
      return `${v4Addr}:${port}`;
    if (_.isEmpty(authServers))
      v4Addr = await execFile("dig", ["A", "+short", "+time=2", "+tries=2", host]).then((result) => lastLine(result.stdout)).catch((err) => null);
    else
      v4Addr = await Promise.any(authServers.map(async (server) => execFile("dig", ["A", `@${server}`, "+short", "+time=2", "+tries=2", host]).then((result) => lastLine(result.stdout)))).catch((err) => null);
    if (v4Addr && new Address4(v4Addr).isValid()) {
      this.dnsCache.set(`v4::${host}`, v4Addr);
      return `${v4Addr}:${port}`;
    }
    return null;
  }
}

module.exports.WireguardMeshAutomata = WireguardMeshAutomata;
