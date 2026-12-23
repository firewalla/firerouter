/*    Copyright 2019-2026 Firewalla Inc.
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

const Plugin = require('../plugin.js');
const pl = require('../plugin_loader.js');
const _ = require('lodash');
const url = require('url');
const { v4: uuidv4 } = require("uuid");

const r = require('../../util/firerouter');

const {exec, execFile} = require('child-process-promise');
const { spawn } = require('child_process');

const fs = require('fs');
const Promise = require('bluebird');
const {Address4, Address6} = require('ip-address');
const uuid = require('uuid');
const ip = require('ip');
const AsyncLock = require('async-lock');
const LOCK_PD_CALC = "LOCK_PD_CALC";
const lock = new AsyncLock();

const Message = require('../../core/Message.js');
const wrapIptables = require('../../util/util.js').wrapIptables;

const event = require('../../core/event.js');
const era = require('../../event/EventRequestApi.js');
const EventConstants = require('../../event/EventConstants.js');
const pclient = require('../../util/redis_manager.js').getPublishClient();
const rclient = require('../../util/redis_manager.js').getPrimaryDBRedisClient();
const validator = require('validator');

Promise.promisifyAll(fs);

const routing = require('../../util/routing.js');
const util = require('../../util/util.js');
const sysctl = require('../../util/sysctl.js');
const platform = require('../../platform/PlatformLoader.js').getPlatform();

const DHCP_RESTART_INTERVAL = 4;
const ON_OFF_THRESHOLD = 2;
const OFF_ON_THRESHOLD = 5;
// Conntrack fallback monitor duration (seconds)
const CONNTRACK_MONITOR_SEC_DEFAULT = 5;
const CONNTRACK_MONITOR_SEC_AFTER_SUCCESS = 8;
const CONNTRACK_MONITOR_SEC_AFTER_FAILURE = 10;
// seconds, matches the timeout osi_exception_set is created with in prepare_network_env.sh
const OSI_EXCEPTION_TIMEOUT = 600;
// the expected captive check page is under 100 bytes, the rest leaves room for a portal's redirect page
const HTTP_CHECK_MAX_OUTPUT = 64 * 1024;
// firemain creates it on start, /dev/shm is empty after a reboot
const FIREMAIN_TOUCH_FILE = "/dev/shm/main.touch";
// dhclient syntax of the dhcpOptions keys the app and MSP write, any other key is sent as text
const DHCLIENT_SEND_FORMATS = {
  "dhcp-lease-time": "uint32",
  "host-name": "text",
  "vendor-class-identifier": "text",
  "dhcp-client-identifier": "text",
  "vendor-encapsulated-options": "text",
};

const DUID_RECORD_MAX = 10;

// Ping test result enum: success = pass, failed = partial (some packets), all_failed = 0 received (dest may be unreachable)
const PING_RESULT_SUCCESS = 'success';
const PING_RESULT_FAILED = 'failed';
const PING_RESULT_ALL_FAILED = 'all_failed';

// Longest a withdrawn prefix is kept as a deprecated address. A host will not honour more than
// 2 hours anyway (RFC 4862 5.5.3(e)), which is also dnsmasq's own ceiling.
const MAX_DEPRECATED_PREFIX_LIFETIME = 7200;
// Floor used when the upstream lease is already fully expired (e.g. a WAN outage outlasted it).
// LAN clients cache their own, usually much longer, preferred lifetime and have no other way to
// learn the prefix is gone, so it's still worth one short-lived withdrawal advertisement rather
// than staying silent.
const MIN_DEPRECATED_PREFIX_LIFETIME = 120;

const IP6_NUM_DISCARD_DEPRECATED = 100;
const IP6_NUM_MAX = 1000;

/** AbortController-compatible helper for environments where AbortController is not defined (e.g. older Node). */
function createAbortController() {
  const listeners = [];
  const signal = {
    aborted: false,
    addEventListener(ev, fn) {
      if (ev === 'abort') listeners.push(fn);
    },
    removeEventListener(ev, fn) {
      if (ev === 'abort') {
        const i = listeners.indexOf(fn);
        if (i !== -1) listeners.splice(i, 1);
      }
    }
  };
  return {
    signal,
    abort() {
      if (signal.aborted) return;
      signal.aborted = true;
      listeners.forEach((fn) => fn());
    }
  };
}

const ndppdConfDir = `${r.getUserConfigFolder()}/ndppd`;
const mcproxyConfDir = `${r.getUserConfigFolder()}/mcproxy`;
const dhcpcd6ConfDir = `${r.getUserConfigFolder()}/dhcpcd6`;

// what a WAN check of the interface finds may differ after these: its link, uplink, address, DNS or presence changed
const STATE_CHANGE_EVENTS = new Set([event.EVENT_IF_UP, event.EVENT_IF_DOWN, event.EVENT_WLAN_UP, event.EVENT_WLAN_DOWN,
  event.EVENT_IP_CHANGE, event.EVENT_IP6_CHANGE, event.EVENT_DNS6_CHANGE, event.EVENT_IF_PRESENT, event.EVENT_IF_DISAPPEAR,
  event.EVENT_WPA_CONNECTED, event.EVENT_WPA_DISCONNECTED]);

class InterfaceBasePlugin extends Plugin {

  static async preparePlugin() {
    await fs.mkdirAsync(`${ndppdConfDir}`, { recursive: true }).catch((err) => { });
    await fs.mkdirAsync(`${mcproxyConfDir}`, { recursive: true }).catch((err) => { });
    await fs.mkdirAsync(`${dhcpcd6ConfDir}`, { recursive: true }).catch((err) => { });
  }

  async isInterfacePresent() {
    return fs.accessAsync(r.getInterfaceSysFSDirectory(this.name), fs.constants.F_OK).then(() => true).catch((err) => false);
  }

  async flushIP(af = null) {
    if (!af || af == 4) {
      await execFile("sudo", ["ip", "-4", "addr", "flush", "dev", this.name]).catch((err) => {
        // interface may not exist, ignore error here
      });
      // make sure to stop dhclient no matter if dhcp is enabled
      if (this.networkConfig.dhcp) {
        await execFile("sudo", ["systemctl", "stop", `firerouter_dhclient@${this.name}`]).catch((err) => {});
      }
    }
    if (!af || af == 6) {
      // Snapshot before the flush below wipes it, see _deprecateObsoleteIPv6Prefixes: a prefix that
      // does not come back is a renumbering.
      if (this.isLAN())
        this._previousIP6s = await this._getGlobalIPv6Addresses();
      // make sure to stop dhcpv6 client no matter if dhcp6 is enabled
      if (this.networkConfig.dhcp6) {
        await execFile("sudo", ["systemctl", "stop", `firerouter_dhcpcd6@${this.name}`]).catch((err) => {});
      }
      if (this.isWAN() || this.isLAN()) {
        await execFile("sudo", ["ip", "-6", "addr", "flush", "dev", this.name]).catch((err) => {});
        // remove dhcpcd lease file to ensure it will trigger PD_CHANGE event when it is re-applied
        const lease6Filename = await this._getDHCPCDLease6Filename();
        if (lease6Filename)
          await execFile("sudo", ["rm", "-f", lease6Filename]).catch((err) => {});

        await execFile("sudo", ["rm", "-f", this._getDeprecatedDhcpcdFilePath()]).catch((err) => { }); // remove deprecated dhcpcd file
        await execFile("sudo", ["rm", "-f", this._getDhcpcdFilePath()]).catch((err) => { });
        await execFile("sudo", ["rm", "-f", this._getDhcpcdRaFilePath()]).catch((err) => { });
      }
      if (this.networkConfig.ipv6DelegateFrom) {
        const fromIface = this.networkConfig.ipv6DelegateFrom;
        await fs.unlinkAsync(`${r.getInterfacePDCacheDirectory(fromIface)}/${this.name}`).catch((err) =>{});
      }
      // regenerate ipv6 link local address based on EUI64
      await execFile("sudo", ["sysctl", "-w", `net.ipv6.conf.${this.getEscapedNameForSysctl()}.addr_gen_mode=0`]).catch((err) => {});
      await execFile("sudo", ["sysctl", "-w", `net.ipv6.conf.${this.getEscapedNameForSysctl()}.disable_ipv6=1`]).catch((err) => {});
      await execFile("sudo", ["sysctl", "-w", `net.ipv6.conf.${this.getEscapedNameForSysctl()}.disable_ipv6=0`]).catch((err) => {});
    }
  }

  async flush() {
    if (!this.networkConfig) {
      this.log.error(`Network config for ${this.name} is not set`);
      return;
    }
    if (this.networkConfig.enabled) {
      await this.flushIP();
      // remove resolve file in runtime folder
      await fs.unlinkAsync(r.getInterfaceResolvConfPath(this.name)).catch((err) => {});

      // remove delegated prefix file in runtime folder
      await fs.unlinkAsync(r.getInterfaceDelegatedPrefixPath(this.name)).catch((err) => {});

      // remove cached router-advertisement ipv6 address file
      if (this.networkConfig.dhcp6) {
        // *_deprecated is spared: it states how long an already withdrawn upstream prefix stays
        // valid, which a reapply here does not change.
        await exec(`sudo find /dev/shm -maxdepth 1 -name 'dhcpcd.*.${this.name}' ! -name 'dhcpcd.*_deprecated.${this.name}' -delete`).catch((err) => {});
      }
        
      if (this.isWAN() || this.isLAN()) {
        // flush related routing tables
        await routing.flushRoutingTable(`${this.name}_local`).catch((err) => {});
        await routing.flushRoutingTable(`${this.name}_default`).catch((err) => {});

        // remove related policy routing rules
        await routing.removeInterfaceRoutingRules(this.name).catch((err) => {});
        await routing.removeInterfaceGlobalRoutingRules(this.name).catch((err) => {});
        if (this.isLAN())
          await routing.removeInterfaceGlobalLocalRoutingRules(this.name).catch((err) => {});
      }

      if (this.isWAN()) {
        // considered as WAN interface, remove access to "routable"
        await Promise.all([
          routing.removePolicyRoutingRule("all", this.name, routing.RT_WAN_ROUTABLE, 5001).catch((err) => {}),
          routing.removePolicyRoutingRule("all", this.name, routing.RT_WAN_ROUTABLE, 5001, null, 6).catch((err) => {}),
          // restore reverse path filtering settings
          execFile("sudo", ["sysctl", "-w", `net.ipv4.conf.${this.getEscapedNameForSysctl()}.rp_filter=1`]).catch((err) => {})
        ]);
        // remove fwmark defautl route ip rule
        const rtid = await routing.createCustomizedRoutingTable(`${this.name}_default`);
        await Promise.all([
          routing.removePolicyRoutingRule("all", null, `${this.name}_default`, 6001, `${rtid}/${routing.MASK_REG}`).catch((err) => {}),
          routing.removePolicyRoutingRule("all", null, `${this.name}_default`, 6001, `${rtid}/${routing.MASK_REG}`, 6).catch((err) => {}),
          routing.removePolicyRoutingRule("all", "lo", `${this.name}_local`, 499, `${rtid}/${routing.MASK_REG}`).catch((err) => {}),
          routing.removePolicyRoutingRule("all", "lo", `${this.name}_local`, 499, `${rtid}/${routing.MASK_REG}`, 6).catch((err) => {}),
          exec(wrapIptables(`sudo iptables -w -t nat -D FR_PREROUTING -i ${this.name} -m connmark --mark 0x0/${routing.MASK_ALL} -j CONNMARK --set-xmark ${rtid}/${routing.MASK_ALL}`)).catch((err) => {
            this.log.error(`Failed to add inbound connmark rule for WAN interface ${this.name}`, err.message);
          }),
          exec(wrapIptables(`sudo ip6tables -w -t nat -D FR_PREROUTING -i ${this.name} -m connmark --mark 0x0/${routing.MASK_ALL} -j CONNMARK --set-xmark ${rtid}/${routing.MASK_ALL}`)).catch((err) => {
            this.log.error(`Failed to add ipv6 inbound connmark rule for WAN interface ${this.name}`, err.message);
          }),
          this.unmarkOutputConnection(rtid).catch((err) => {
            this.log.error(`Failed to remove outgoing mark for WAN interface ${this.name}`, err.message);
          })
        ]);
      }
      // remove from lan_roubable anyway
      if (this.networkConfig.ipv4 && _.isString(this.networkConfig.ipv4) || this.networkConfig.ipv4s && _.isArray(this.networkConfig.ipv4s)) {
        let ipv4Addrs = [];
        if (this.networkConfig.ipv4 && _.isString(this.networkConfig.ipv4))
          ipv4Addrs.push(this.networkConfig.ipv4);
        if (this.networkConfig.ipv4s && _.isArray(this.networkConfig.ipv4s))
          Array.prototype.push.apply(ipv4Addrs, this.networkConfig.ipv4s);
        ipv4Addrs = ipv4Addrs.filter((v, i, a) => a.indexOf(v) === i);
        for (const addr4 of ipv4Addrs) {
          const addr = new Address4(addr4);
          if (addr.isValid()) {
            const networkAddr = addr.startAddress();
            const cidr = `${networkAddr.correctForm()}/${addr.subnetMask}`;
            await routing.removeRouteFromTable(cidr, null, this.name, routing.RT_WAN_ROUTABLE).catch((err) => { });
            if (this.networkConfig.isolated !== true) {
              // routable to/from other routable lans
              await routing.removeRouteFromTable(cidr, null, this.name, routing.RT_LAN_ROUTABLE).catch((err) => { });
            }
          }
        }
      }
      if (this.networkConfig.ipv6 && (_.isString(this.networkConfig.ipv6) || _.isArray(this.networkConfig.ipv6))) {
        const ipv6Addrs = _.isString(this.networkConfig.ipv6) ? [this.networkConfig.ipv6] : this.networkConfig.ipv6;
        for (const addr6 of ipv6Addrs) {
          const addr = new Address6(addr6);
          if (!addr.isValid())
            continue;
          const networkAddr = addr.startAddress();
          const cidr = `${networkAddr.correctForm()}/${addr.subnetMask}`;
          await routing.removeRouteFromTable(cidr, null, this.name, routing.RT_WAN_ROUTABLE, 6).catch((err) => {});
          await routing.removeRouteFromTable(cidr, null, this.name, routing.RT_LAN_ROUTABLE, 6).catch((err) => {});
        }
      }
      if (this.networkConfig.ipv6DelegateFrom) {
        const fromIface = this.networkConfig.ipv6DelegateFrom;
        await fs.unlinkAsync(`${r.getInterfacePDCacheDirectory(fromIface)}/${this.name}`).catch((err) =>{});
      }
      if (this.networkConfig.ipv6PassthroughFrom) {
        await execFile("sudo", ["systemctl", "stop", `firerouter_ndppd@${this.name}`]).catch((err) => { });
        await fs.unlinkAsync(`${ndppdConfDir}/${this.name}.conf`).catch((err) => { });
        await execFile("sudo", ["systemctl", "stop", `firerouter_mcproxy@${this.name}`]).catch((err) => { });
        await fs.unlinkAsync(`${mcproxyConfDir}/${this.name}.conf`).catch((err) => { });
      }
      if (this.networkConfig.dhcp6) {
        await fs.unlinkAsync(this._getDHCPCD6ConfigPath()).catch((err) => {});
      }
      if (this.networkConfig.dhcp) {
        await fs.unlinkAsync(this._getDHClientConfigPath()).catch((err) => {});
        await fs.unlinkAsync(this._getDHClientEnvPath()).catch((err) => {});
      }
      if (this.isWAN() || this.isLAN()) {
        await Promise.all([
          routing.removePolicyRoutingRule("all", this.name, routing.RT_LAN_ROUTABLE, 5002).catch((err) => { }),
          routing.removePolicyRoutingRule("all", this.name, routing.RT_LAN_ROUTABLE, 5002, null, 6).catch((err) => { }),
        ]);
      }
    }

    // This is a special logic that hwAddr will NOT be reset to factory during FLUSH
    // because it may cause endless loop
    // if (this.networkConfig.hwAddr) {
    //   await this.resetHardwareAddress();
    // }
  }

  /**
   * Returns true if a full flush() is needed before apply(), false if only flushIP + apply() is enough.
   * When only IP-related or ipv6DelegateFrom (and other "soft") fields change, no need to tear down
   * the interface; flushIP + apply() is sufficient. Structural changes (enabled, meta, mtu, etc.) require full flush.
   */
  isFullFlushNeeded(newConfig) {
    if (!this.networkConfig || !newConfig)
      return true;
    // Keys that can be updated with flushIP + apply only (no interface teardown)
    const SOFT_KEYS = [
      'ipv4', 'ipv4s', 'ipv6', 'dhcp', 'dhcp6', 'ipv6DelegateFrom',
      'gateway', 'gateway6', 'nameservers', 'dns6Servers',
      'allowNTPviaDHCP', 'dhcpOptions'
    ];
    const allKeys = _.union(Object.keys(this.networkConfig), Object.keys(newConfig));
    for (const key of allKeys) {
      if (SOFT_KEYS.includes(key))
        continue;
      if (!_.isEqual(this.networkConfig[key], newConfig[key]))
        return true;
    }
    return false;
  }

  async flushFast() {
    await this.flushIP();
  }

  getConfigChangeType(newConfig) {
    if (this.isFullFlushNeeded(newConfig))
      return Plugin.CHANGE_FULL;
    return Plugin.CHANGE_IP_ONLY;
  }

  async configure(networkConfig) {
    await super.configure(networkConfig);
    if (!networkConfig.meta)
      networkConfig.meta = {};
    if (!networkConfig.meta.uuid)
      networkConfig.meta.uuid = uuid.v4();
    this.phyName = this.name;
    if (this.name.endsWith(":0")) {
      // alias interface, strip suffix in physical dev name 
      this.phyName = this.name.substring(0, this.name.length - 2);
    }
  }

  _getResolvConfFilePath() {
    return `/run/resolvconf/interface/${this.name}.dhclient`;
  }


  _getDeprecatedDhcpcdFilePath() {
    return `/run/resolvconf/interface/${this.name}.dhcpcd`;
  }

  _getDhcpcdFilePath() {
    return `/run/resolvconf/interface/${this.name}.dhcpcd.v6`;
  }

  _getDhcpcdRaFilePath() {
    return `/run/resolvconf/interface/${this.name}.dhcpcd.ra`;
  }

  async _getDHCPCDLease6Filename() {
    let dhcpcdBinPath = platform.getBinaryPath() + '/dhcpcd';
    // this.log.debug(`checking if dhcpcd binary exists: ${dhcpcdBinPath}`);
    if (!await fs.accessAsync(dhcpcdBinPath, fs.constants.F_OK).then(() => true).catch((err) => false)) {
      dhcpcdBinPath = 'dhcpcd';
    }
    const version = await exec(`${dhcpcdBinPath} --version | head -n 1 | awk '{print $2}'`).then(result => result.stdout.trim()).catch((err) => {
      this.log.error(`Failed to get dhcpcd version`, err.message);
      return null;
    });
    if (!version)
      return null;
    // only the 6.x Debian package differs; 7.x and later (incl. our 9.x build) share one layout
    if (version.startsWith("6."))
      return `/var/lib/dhcpcd5/dhcpcd-${this.name}.lease6`;
    return `/var/lib/dhcpcd/${this.name}.lease6`;
  }

  isWAN() {
    if (!this.networkConfig)
      return false;
    // user defined type in meta supersedes default determination logic
    if (this.networkConfig.meta && this.networkConfig.meta.type === "wan") {
      return true;
    }
    if (this.networkConfig.dhcp || ((this.networkConfig.ipv4 || this.networkConfig.ipv4s) && this.networkConfig.gateway))
      return true;
    return false;
  }

  isLAN() {
    if (!this.networkConfig)
      return false;
    // user defined type in meta supersedes default determination logic
    if (this.networkConfig.meta && this.networkConfig.meta.type === "lan") {
      return true;
    }
    if ((this.networkConfig.ipv4 || this.networkConfig.ipv4s) && (!this.networkConfig.dhcp && !this.networkConfig.gateway))
      // ip address is set but neither dhcp nor gateway is set, considered as LAN interface
      return true;
    return false;
  }

  getBaseIntf() {
    return null;
  }

  async createInterface() {
    return true;
  }

  async interfaceUpDown() {
    if (this.networkConfig.enabled) {
      await execFile("sudo", ["ip", "link", "set", this.name, "up"]);
    } else {
      await execFile("sudo", ["ip", "link", "set", this.name, "down"]);
    }
  }

  _calculateSubPrefix(parentPrefix, subId) {
    const length = parentPrefix.split('/')[1];
    if (length > 64 || subId >= (1 << (64 - length))) {
      this.log.error(`Sub id ${subId} is too large to accomodate in sub prefix ${parentPrefix} for ${this.name}`);
      return null;
    }
    const prefixAddr6 = new Address6(parentPrefix);
    const subIdHex = Number(subId).toString(16);
    const subIdAddr6 = new Address6(`0000:0000:0000:${subIdHex}::/64`);
    const subPrefix = Address6.fromBigInteger(prefixAddr6.bigInteger().add(subIdAddr6.bigInteger()));
    return `${subPrefix.correctForm()}/64`;
  }

  // null if the file cannot be read
  async _readDelegatedPrefixes(iface) {
    return fs.readFileAsync(r.getInterfaceDelegatedPrefixPath(iface), {encoding: "utf8"}).then(content => content.trim().split("\n").filter(line => line.length > 0)).catch((err) => null);
  }

  async _findSubPrefix(fromIface, prefixes) {
    const pdCacheDir = r.getInterfacePDCacheDirectory(fromIface);
    if (!_.isArray(prefixes))
      return null;
    const prefixIfaceMap = {};
    const files = await fs.readdirAsync(pdCacheDir);
    for (const file of files) {
      const addr = await fs.readFileAsync(`${pdCacheDir}/${file}`, { encoding: 'utf8' }).then(r => r.trim());
      if (addr) {
        const addr6 = new Address6(addr);
        if (addr6.isValid()) {
          prefixIfaceMap[addr] = file;
          if (file === this.name
            && prefixes.some(p => {
              const prefix6 = new Address6(p);
              return prefix6.isValid() && addr6.isInSubnet(prefix6)
            })
          ) {
            return addr;
          }
        }
      }
    }
    for (const prefix of prefixes) {
      for (let i = 0; true; i++) {
        const addr = this._calculateSubPrefix(prefix, i);
        if (!addr)
          break;
        if (!prefixIfaceMap.hasOwnProperty(addr))
          return addr;
      }
    }
    return null;
  }

  async prepareEnvironment() {
    // create runtime directory
    await execFile("mkdir", ["-p", r.getInterfacePDCacheDirectory(this.name)]).catch((err) => {});
    // create routing tables and add rules for interface
    if (this.isWAN() || this.isLAN()) {
      await routing.initializeInterfaceRoutingTables(this.name);
      if (!this.networkConfig.enabled)
        return;
      await routing.createInterfaceRoutingRules(this.name, this.networkConfig.noSelfRoute, this.isWAN());
      await routing.createInterfaceGlobalRoutingRules(this.name);
      if (this.isLAN())
        await routing.createInterfaceGlobalLocalRoutingRules(this.name);
    }

    if (this.isWAN()) {
      // loosen reverse path filtering settings, this is necessary for dual WAN
      await execFile("sudo", ["sysctl", "-w", `net.ipv4.conf.${this.getEscapedNameForSysctl()}.rp_filter=2`]).catch((err) => {});
      // create fwmark default route ip rule for WAN interface. Application should add this fwmark to packets to implement customized default route
      const rtid = await routing.createCustomizedRoutingTable(`${this.name}_default`);
      // left loose for dhcp, the dhclient hook sets it from the lease's subnet mask
      const arpLevel = this.networkConfig.dhcp ? 0 : 1;
      await Promise.all(
        [
          sysctl.setValue(`net.ipv4.conf.${this.getEscapedNameForSysctl()}.arp_announce`, arpLevel).catch((err) => {}),
          sysctl.setValue(`net.ipv4.conf.${this.getEscapedNameForSysctl()}.arp_ignore`, arpLevel).catch((err) => {}),
          routing.createPolicyRoutingRule("all", null, `${this.name}_default`, 6001, `${rtid}/${routing.MASK_REG}`),
          routing.createPolicyRoutingRule("all", null, `${this.name}_default`, 6001, `${rtid}/${routing.MASK_REG}`, 6),
          routing.createPolicyRoutingRule("all", "lo", `${this.name}_local`, 499, `${rtid}/${routing.MASK_REG}`),
          routing.createPolicyRoutingRule("all", "lo", `${this.name}_local`, 499, `${rtid}/${routing.MASK_REG}`, 6),
          exec(wrapIptables(`sudo iptables -w -t nat -A FR_PREROUTING -i ${this.name} -m connmark --mark 0x0/${routing.MASK_ALL} -j CONNMARK --set-xmark ${rtid}/${routing.MASK_ALL}`)).catch((err) => { // do not reset connmark if it is already set in mangle table
            this.log.error(`Failed to add inbound connmark rule for WAN interface ${this.name}`, err.message);
          }),
          exec(wrapIptables(`sudo ip6tables -w -t nat -A FR_PREROUTING -i ${this.name} -m connmark --mark 0x0/${routing.MASK_ALL} -j CONNMARK --set-xmark ${rtid}/${routing.MASK_ALL}`)).catch((err) => {
            this.log.error(`Failed to add ipv6 inbound connmark rule for WAN interface ${this.name}`, err.message);
          })
        ]
      );
    }
  }

  _getDHCPCD6ConfigPath() {
    return `${r.getUserConfigFolder()}/dhcpcd6/${this.name}.conf`;
  }

  isIPv6Enabled() {
    return this.networkConfig.dhcp6 || // DHCP
      this.networkConfig.ipv6 && (_.isString(this.networkConfig.ipv6) || _.isArray(this.networkConfig.ipv6)) || // Static
      this.networkConfig.ipv6DelegateFrom || // Delegate
      this.networkConfig.ipv6PassthroughFrom; // Passthrough
  }

  getEscapedNameForSysctl() {
    return this.name.replace(/\./gi, "/");
  }

  async applyIpv6Settings() {
    const disabled = this.isIPv6Enabled() ? 0 : 1;
    await execFile("sudo", ["sysctl", "-w", `net.ipv6.conf.${this.getEscapedNameForSysctl()}.disable_ipv6=${disabled}`])
      .catch((err) => {
        this.log.error("Failed to set accept_ra, err", err)
      });

    if(disabled) {
      this._previousIP6s = null;
      await this._saveOldIPv6Prefixes([]);
      return;
    }

    await sysctl.setValue(`net.ipv6.conf.${this.getEscapedNameForSysctl()}.use_tempaddr`, 0);

    if (this.networkConfig.dhcp6) {
      // add link local route to interface local and default routing table
      await routing.addRouteToTable("fe80::/64", null, this.name, `${this.name}_local`, null, 6).catch((err) => {});
      await routing.addRouteToTable("fe80::/64", null, this.name, `${this.name}_default`, null, 6).catch((err) => {});
      // pdSize, numOfPDs and pdHints are all written into the dhcpcd.conf below, which is
      // line-oriented, so a value carrying a control character would add a dhcpcd directive of its
      // own. numOfPDs also bounds the loop that builds those lines, and "Infinity" is valid json
      const pdSize = util.toBoundedInt(this.networkConfig.dhcp6.pdSize, 1, 64);
      if (this.networkConfig.dhcp6.pdSize && !pdSize)
        this.fatal(`Prefix delegation size should be an integer no more than 64 on ${this.name}, ${this.networkConfig.dhcp6.pdSize}`);
      let content = await fs.readFileAsync(`${r.getFireRouterHome()}/etc/dhcpcd.conf.template`, {encoding: "utf8"});
      // numOfPDs bounds the generation loop below, so it needs a ceiling - but one that still admits
      // every count a saved config can carry. The app caps at 8 and nothing else bounds it, so the
      // limit here is dhcpcd's: it builds one message holding every IA and each needs at least 16
      // bytes, so a count past a few thousand cannot fit an ordinary UDP datagram however it is
      // framed. Refuse beyond that instead of quietly asking for one prefix in place of the saved
      // number - an absent or unparseable value is the only case that falls back
      const numOfPDs = util.toBoundedInt(this.networkConfig.dhcp6.numOfPDs, 1, Number.MAX_VALUE) || 1;
      if (numOfPDs > 4096)
        this.fatal(`Prefix delegation count should be no more than 4096 on ${this.name}, ${this.networkConfig.dhcp6.numOfPDs}`);
      const pdHints = this.networkConfig.dhcp6.pdHints || [];
      // control characters only: pdHints has no producer in the repo, so the value shape is
      // unverified and a stricter check (an Address6 parse) risks rejecting what the real caller sends
      if (pdHints.some(hint => util.REGEX_CONTROL_CHARS.test(String(hint))))
        this.fatal(`Prefix delegation hint contains a control character on ${this.name}`);
      // an explicit DUID, e.g. an HA standby taking over the active's identity, so the ISP keeps
      // the same IA_NA and delegated prefix. checked before anything is written: the value goes
      // into a shell command in _setDuid
      let fixedDuid = null;
      if (this.networkConfig.dhcp6.duid !== undefined) {
        fixedDuid = util.normalizeDuid(this.networkConfig.dhcp6.duid);
        if (!fixedDuid)
          this.fatal(`Invalid DHCPv6 DUID on ${this.name}`);
      }
      const rapidCommitOpts = this.networkConfig.dhcp6.rapidCommit === false ? "#option rapid_commit" : "option rapid_commit";
      const ianaOpts = this.networkConfig.dhcp6.iana === false ? "" : "ia_na"; // by default ia_na will be specified unless explicitly disabled
      const pdOpts = [];
      for (let i = 1; i <= numOfPDs; i++) {
        if (i <= pdHints.length)
          pdOpts.push(`ia_pd ${i}/${pdHints[i - 1]} not_exist/1`);
        else
          pdOpts.push(`ia_pd ${i}${pdSize ? `/::/${pdSize}` : ""} not_exist/1`);
      }
      content = content.replace(/%RAPID_COMMIT_OPTS%/g, rapidCommitOpts);
      content = content.replace(/%IA_NA_OPTS%/g, ianaOpts);
      // a function replacement, so the pdHint inside pdOpts is inserted literally. a string
      // replacement would read $& $` $' in it as substitution patterns and splice parts of this
      // template back in, newlines and all, which is how a hint with no control character in it
      // still reaches dhcpcd as a directive of its own
      content = content.replace(/%IA_PD_OPTS%/g, () => pdOpts.join('\n'));
      await fs.writeFileAsync(this._getDHCPCD6ConfigPath(), content);
      // a fixed duid wins over the duid type; otherwise customize the duid type
      if (fixedDuid) {
        await this._setDuid(fixedDuid);
      } else {
        // the duid on disk came from a config that no longer sets one (e.g. it was another box's):
        // replace it with this box's own even if the type matches, and keep the mark until that worked
        const wasFixed = await this._hasFixedDuid();
        let ownDuid = this.networkConfig.dhcp6.duidType
          ? await this._genDuid(this.networkConfig.dhcp6.duidType, wasFixed)
          : await this._resetDuid(wasFixed);
        // a type this box cannot generate (e.g. DUID-EN) would leave the other box's duid in place
        if (wasFixed && !ownDuid)
          ownDuid = await this._resetDuid(true);
        if (wasFixed && ownDuid)
          await this._clearFixedDuid();
      }

      const passthroughEnvFile = `${dhcpcd6ConfDir}/ipv6_passthrough_${this.name}.env`;
      if (this.networkConfig.dhcp6.ipv6Passthrough) {
        await fs.writeFileAsync(passthroughEnvFile, "ipv6_passthrough=1").catch((err) => {
          this.log.error(`Failed to write ipv6 passthrough env file, ${err.message}`);
        });
      } else {
        await fs.unlinkAsync(passthroughEnvFile).catch((err) => { });
      }
      
      // start dhcpcd for SLAAC and stateful DHCPv6 if necessary
      await execFile("sudo", ["systemctl", "restart", `firerouter_dhcpcd6@${this.name}`]).catch((err) => {
        this.fatal(`Failed to enable dhcpv6 client on interface ${this.name}: ${err.message}`);
      });
    } else {
      if (this.networkConfig.ipv6 && (_.isString(this.networkConfig.ipv6) || _.isArray(this.networkConfig.ipv6))) {
        // add link local route to interface local and default routing table
        await routing.addRouteToTable("fe80::/64", null, this.name, `${this.name}_local`, null, 6).catch((err) => {});
        await routing.addRouteToTable("fe80::/64", null, this.name, `${this.name}_default`, null, 6).catch((err) => {});
        const ipv6Addrs = _.isString(this.networkConfig.ipv6) ? [this.networkConfig.ipv6] : this.networkConfig.ipv6;
        for (const addr6 of ipv6Addrs) {
          await execFile("sudo", ["ip", "-6", "addr", "add", addr6, "dev", this.name]).catch((err) => {
            this.log.debug(`Failed to set ipv6 addr ${addr6} for interface ${this.name}`, err.message);
          });
        }
      }

      if (this.networkConfig.ipv6DelegateFrom && this.networkConfig.ipv6PassthroughFrom) {
        this.fatal(`ipv6DelegateFrom and ipv6PassthroughFrom are mutually exclusive on interface ${this.name}`);
        return;
      }

      if (this.networkConfig.ipv6DelegateFrom) {
        const fromIface = this.networkConfig.ipv6DelegateFrom;
        const parentIntfPlugin = pl.getPluginInstance("interface", fromIface);
        if (!parentIntfPlugin)
          this.fatal(`IPv6 delegate from interface ${fromIface} is not found for ${this.name}`);
        this.subscribeChangeFrom(parentIntfPlugin);
        if (await parentIntfPlugin.isInterfacePresent() === false) {
          this.log.warn(`Interface ${fromIface} is not present yet`);
        } else {
          // assign sub prefix id for this interface
          await lock.acquire(LOCK_PD_CALC, async () => {
            const prefixes = await this._readDelegatedPrefixes(fromIface);
            if (!prefixes)
              this.log.error(`Delegated prefix from ${fromIface} for ${this.name} is not found`);
            const subPrefix = await this._findSubPrefix(fromIface, prefixes);
            let ipChanged = false;
            if (subPrefix) {
              // clear previously assigned prefixes in the cache file
              await fs.unlinkAsync(`${r.getInterfacePDCacheDirectory(fromIface)}/${this.name}`).catch((err) =>{});
              // add link local route to interface local and default routing table
              await routing.addRouteToTable("fe80::/64", null, this.name, `${this.name}_local`, null, 6).catch((err) => { });
              await routing.addRouteToTable("fe80::/64", null, this.name, `${this.name}_default`, null, 6).catch((err) => { });
              const addr = new Address6(subPrefix);
              if (!addr.isValid()) {
                this.log.error(`Invalid sub-prefix ${subPrefix.correctForm()} for ${this.name}`);
              } else {
                // the suffix of the delegated interface is always 1
                await execFile("sudo", ["ip", "-6", "addr", "add", `${addr.correctForm()}1/${addr.subnetMask}`, "dev", this.name]).catch((err) => {
                  this.log.debug(`Failed to set ipv6 addr ${subPrefix} for interface ${this.name}`, err.message);
                });
                ipChanged = true;
              }
              if (ipChanged) {
                // write newly assigned prefixes to the cache file
                await fs.writeFileAsync(`${r.getInterfacePDCacheDirectory(fromIface)}/${this.name}`, subPrefix, { encoding: 'utf8' }).catch((err) => { });
              }
            }
          });
        }
      } 
      if (this.networkConfig.ipv6PassthroughFrom) {
        do {
          // generate LAN GUA address
          const fromWANPlugin = pl.getPluginInstance("interface", this.networkConfig.ipv6PassthroughFrom);
          if (!fromWANPlugin) {
            this.log.error(`Failed to get ${this.networkConfig.ipv6PassthroughFrom} interface plugin.`);
            break;
          }
          this.subscribeChangeFrom(fromWANPlugin);

          // Get this interface's MAC and generate EUI-64 IID
          const mac = await this.getHardwareAddress();
          if (!mac) {
            this.log.error(`Failed to get hardware address of ${this.name}`);
            break;
          }
          const iid = this._macToEUI64(mac);

          // Combine prefix + IID into a full /64 address
          const prefix64Upper = await this._getIpv6PassthroughPrefix64Upper();
          if (!prefix64Upper) {
            this.log.error(`Failed to get prefix64Upper.`);
            break;
          }
          const fullAddr = `${prefix64Upper}:${iid}/64`;
          const addrObj = new Address6(fullAddr);
          if (!addrObj.isValid()) {
            this.log.error(`Generated invalid IPv6 address: ${fullAddr}`);
            break;
          }

          this.log.debug(`Adding IPv6 address ${addrObj.correctForm()} to ${this.name}`);
          await execFile("sudo", ["ip", "-6", "addr", "add", `${addrObj.correctForm()}/64`, "dev", this.name]).catch((err) => {
            this.log.warn(`Failed to add IPv6 addr ${addrObj.correctForm()} to ${this.name}`, err.message);
          });

          // generate ndppd.conf file
          const prefix = `${prefix64Upper}::/64`;
          await this._writeNdppdConfigFile(fromWANPlugin.name, this.name, prefix);

          // start ndppd
          await execFile("sudo", ["systemctl", "restart", `firerouter_ndppd@${this.name}`]).catch((err) => {
            this.log.error(`Failed to start ndppd service for ${this.name}`, err.message);
          });

          // relay downstream MLD group membership to the WAN side, for gear that needs MLD snooping instead of NDP
          const tableNum = this._mcproxyTableNumber();
          if (tableNum !== null) {
            await this._writeMcproxyConfigFile(fromWANPlugin.name, this.name, tableNum);
            await execFile("sudo", ["systemctl", "restart", `firerouter_mcproxy@${this.name}`]).catch((err) => {
              this.log.error(`Failed to start mcproxy service for ${this.name}`, err.message);
            });
          }
        } while(0);
      } else {
        await execFile("sudo", ["systemctl", "stop", `firerouter_ndppd@${this.name}`]).catch((err) => { });
        await execFile("sudo", ["systemctl", "stop", `firerouter_mcproxy@${this.name}`]).catch((err) => { });
      }
      // TODO: do not support static dns nameservers for IPv6 currently
    }
    // the new addresses are in place now, so this can tell which prefixes are really gone
    await this._deprecateObsoleteIPv6Prefixes(this._previousIP6s);
    this._previousIP6s = null;
  }

  // isNeeded runs under the apply lock, so a queued duplicate sees what the first one added
  async reapplyIpv6Settings(isNeeded) {
    pl.acquireApplyLock(async () => {
      if (isNeeded && !await isNeeded())
        return;
      await this.flushIP(6).then(() => this.applyIpv6Settings()).then(() => this.changeRoutingTables()).then(() => {
        // trigger downstream plugins to reapply, e.g., nat for ipv6
        this.propagateConfigChanged(Plugin.CHANGE_IP_ONLY);
        this._reapplyNeeded = false;
        pl.scheduleReapply();
        return pl.publishIfaceChangeApplied();
      }).catch((err) => {
        this.log.error(`Failed to reapply IPv6 settings on ${this.name}`, err.message);
      });
    });
  }

  // asks the interface: pd_cache can name a sub prefix whose address was never added or did not survive a reboot
  async _lacksSubPrefixAddress(fromIface) {
    const subPrefix = await this._findSubPrefix(fromIface, await this._readDelegatedPrefixes(fromIface));
    if (!subPrefix) // none delegated, or none left for this LAN
      return false;
    const subnet = new Address6(subPrefix);
    return !(await this._getGlobalIPv6Addresses()).some(a => new Address6(a.addr).isInSubnet(subnet));
  }

  _getIPv6PrefixCidr(ip6) {
    const addr = new Address6(ip6);
    if (!addr.isValid())
      return null;
    return `${addr.startAddress().correctForm()}/${addr.subnetMask}`;
  }

  async _getGlobalIPv6Addresses() {
    return exec(`ip -6 -o addr show dev ${this.name} scope global -deprecated`, {encoding: "utf8"})
      .then((result) => this._parseIPv6AddrShow(result.stdout))
      .catch((err) => {
        this.log.debug(`Failed to list ipv6 addresses of ${this.name}`, err.message);
        return [];
      });
  }

  _parseIPv6AddrShow(stdout) {
    return (stdout || "").trim().split("\n").filter(line => line.length > 0).map((line) => {
      return {addr: line.trim().split(/\s+/)[3]};
    }).filter(a => a.addr && a.addr.includes("/"));
  }

  // Withdrawn prefixes dnsmasq still advertises as deprecated on this LAN, [{prefix, expiresAt}].
  // Kept in /dev/shm by interface name, so they survive a re-apply but not a reboot.
  _getOldPrefixFilePath() {
    return `/dev/shm/firerouter_old_prefix.${this.name}`;
  }

  async getOldIPv6Prefixes() {
    const records = await fs.readFileAsync(this._getOldPrefixFilePath(), {encoding: "utf8"}).then(JSON.parse).catch((err) => []);
    const now = Date.now() / 1000;
    // a bad line makes dnsmasq refuse to start for every LAN, so only well-formed entries get out of here
    return (Array.isArray(records) ? records : []).filter(r => r && typeof r.prefix === "string" && new Address6(r.prefix).isValid()
      && Number.isInteger(r.expiresAt) && r.expiresAt > now);
  }

  async _saveOldIPv6Prefixes(records) {
    if (records.length === 0)
      return fs.unlinkAsync(this._getOldPrefixFilePath()).catch((err) => {});
    // advertising a withdrawn prefix is best effort, a full /dev/shm must not fail the apply
    await fs.writeFileAsync(this._getOldPrefixFilePath(), JSON.stringify(records)).catch((err) => {
      this.log.warn(`Failed to record withdrawn ipv6 prefixes of ${this.name}`, err.message);
    });
  }

  _selectPrefixesToDeprecate(previousIP6s, oldPrefixes, currentPrefixes) {
    const seen = new Set();
    const result = [];
    for (const {addr} of previousIP6s || []) {
      const prefix = this._getIPv6PrefixCidr(addr);
      if (!prefix || currentPrefixes.has(prefix) || seen.has(prefix))
        continue;
      seen.add(prefix);
      result.push({prefix});
    }
    for (const {prefix, expiresAt} of oldPrefixes || []) {
      if (currentPrefixes.has(prefix) || seen.has(prefix))
        continue;
      seen.add(prefix);
      result.push({prefix, expiresAt});
    }
    return result;
  }

  async _deprecateObsoleteIPv6Prefixes(previousIP6s) {
    if (!this.isLAN() || !this.isIPv6Enabled())
      return;
    const currentPrefixes = new Set((await this._getGlobalIPv6Addresses()).map(a => this._getIPv6PrefixCidr(a.addr)).filter(Boolean));
    const toDeprecate = this._selectPrefixesToDeprecate(previousIP6s, await this.getOldIPv6Prefixes(), currentPrefixes);

    const records = [];
    for (const {prefix, expiresAt} of toDeprecate) {
      // a prefix that was already withdrawn keeps its window, it is never renewed by a re-apply
      const expiry = _.isNumber(expiresAt) ? expiresAt : Date.now() / 1000 + this._clampDeprecationLifetime(await this._getDeprecationLifetime(prefix));
      this.log.info(`Deprecating previous ipv6 prefix ${prefix} on ${this.name} until ${Math.floor(expiry)}`);
      records.push({prefix, expiresAt: Math.floor(expiry)});
    }
    await this._saveOldIPv6Prefixes(records);
  }

  _clampDeprecationLifetime(lifetime) {
    return _.isNumber(lifetime) && lifetime >= MIN_DEPRECATED_PREFIX_LIFETIME ? lifetime : MIN_DEPRECATED_PREFIX_LIFETIME;
  }

  // Time left to advertise a withdrawn prefix: what's left of the upstream lease (from the
  // firerouter_dhcpcd_record_lease hook), capped at MAX_DEPRECATED_PREFIX_LIFETIME, 0 if already
  // gone. A static prefix has no upstream lease and gets the full ceiling.
  async _getDeprecationLifetime(prefix) {
    const fromIface = this.networkConfig.ipv6DelegateFrom || this.networkConfig.ipv6PassthroughFrom;
    if (!fromIface)
      return MAX_DEPRECATED_PREFIX_LIFETIME;
    const path = this.networkConfig.ipv6DelegateFrom
      ? `/dev/shm/dhcpcd.pd_deprecated.${fromIface}`
      : `/dev/shm/dhcpcd.ra_deprecated.${fromIface}`;
    const [content, stat] = await Promise.all([
      fs.readFileAsync(path, {encoding: "utf8"}).catch((err) => null),
      fs.statAsync(path).catch((err) => null)
    ]);
    const addr = new Address6(prefix);
    if (!content || !addr.isValid())
      return MAX_DEPRECATED_PREFIX_LIFETIME;
    const elapsedSinceWrite = stat ? Math.max(0, Math.floor(Date.now() / 1000) - Math.floor(stat.mtimeMs / 1000)) : 0;
    for (const entry of content.trim().split(",").filter(e => e.length > 0)) {
      const [upstreamPrefix, remaining] = entry.split("@", 2);
      const upstream = new Address6(upstreamPrefix);
      // entries for other, or no longer relevant, prefixes are simply skipped
      if (!upstream.isValid() || !addr.isInSubnet(upstream))
        continue;
      // empty is unknown, not expired - Number("") is 0, which would read as "already gone"
      const left = remaining && remaining.length > 0 ? Number(remaining) : NaN;
      if (!Number.isInteger(left))
        return MAX_DEPRECATED_PREFIX_LIFETIME;
      return Math.max(0, Math.min(left - elapsedSinceWrite, MAX_DEPRECATED_PREFIX_LIFETIME));
    }
    return MAX_DEPRECATED_PREFIX_LIFETIME;
  }

  // return e.g."2001:0db8:0000:0001"
  async _getIpv6PassthroughPrefix64Upper() {
    const fromWANPlugin = pl.getPluginInstance("interface", this.networkConfig.ipv6PassthroughFrom);
    if (!fromWANPlugin) {
      this.log.error(`WAN interface ${this.networkConfig.ipv6PassthroughFrom} not found!`);
      return null;
    }

    const raFile = `/dev/shm/dhcpcd.ra.${fromWANPlugin.name}`;
    const raContent = await fs.readFileAsync(raFile, { encoding: "utf8" }).catch(() => null);

    // Prefer reading the SLAAC prefix directly from the RA cache.
    // The prefix field (e.g. "2001:db8:0:1::") is written by the hook 'firerouter_dhcpcd_record_lease',
    if (raContent) {
      const prefixMatch = raContent.match(/^prefix=(.+)$/m);
      if (prefixMatch) {
        const prefixStr = prefixMatch[1].trim();
        if (prefixStr) {
          const addr6 = new Address6(`${prefixStr}/64`);
          if (addr6.isValid()) {
            this.log.debug(`Got WAN prefix from RA cache ${raFile}: ${prefixStr}`);
            return addr6.canonicalForm().split(':').slice(0, 4).join(':');
          } else {
            this.log.warn(`Invalid IPv6 prefix parsed from ${raFile}: ${prefixStr}`);
          }
        } else {
          this.log.warn(`Empty prefix value in ${raFile}`);
        }
      } else {
        this.log.warn(`Failed to match prefix in ${raFile}, content: ${raContent.trim()}`);
      }
    }

    return null;
  }

  _macToEUI64(mac) {
    const parts = mac.toLowerCase().split(':');
    // flip U/L bit (bit 1 from LSB of first octet)
    parts[0] = (parseInt(parts[0], 16) ^ 0x02).toString(16).padStart(2, '0');
    // insert ff:fe between byte 3 and 4
    const eui64 = [
      parts[0] + parts[1],
      parts[2] + 'ff',
      'fe' + parts[3],
      parts[4] + parts[5],
    ];
    return eui64.join(':');
  }

  async _writeNdppdConfigFile(wanInterface, lanInterface, prefix) {
    const confPath = `${ndppdConfDir}/${lanInterface}.conf`;
    const content = [
      `proxy ${wanInterface} {`,
      `    router no`,
      `    timeout 500`,
      `    ttl 30000`,
      `    rule ${prefix} {`,
      `        iface ${lanInterface}`,
      `    }`,
      `}`,
      ``
    ].join('\n');

    await fs.writeFileAsync(confPath, content).catch((err) => {
      this.log.error(`Failed to write ndppd config ${confPath}`, err.message);
    });
    this.log.debug(`Written ndppd config to ${confPath}`);
  }

  // Each bridge's mcproxy needs its own MRT6 table (a single global slot per netns), or
  // concurrent instances conflict. Table numbers are derived from the interface name so
  // the id is stable across restarts with no persisted state. Bridges, VLANs on a bond
  // (bondM.N), and plain bonds (bondM) each get their own disjoint offset band so none of
  // these shapes can ever collide: brN -> N+1 (1-999ish); bondM.N -> 2000000+M*10000+N;
  // bondM -> M+1000000.
  //
  // rely on current bridge naming convention.
  _mcproxyTableNumber() {
    let m = this.name.match(/^br(\d+)$/);
    if (m) {
      return parseInt(m[1], 10) + 1;
    }
    m = this.name.match(/^bond(\d+)\.(\d+)$/);
    if (m) {
      return parseInt(m[1], 10) * 10000 + parseInt(m[2], 10) + 2000000;
    }
    m = this.name.match(/^bond(\d+)$/);
    if (m) {
      return parseInt(m[1], 10) + 1000000;
    }
    this.log.error(`Cannot derive an mcproxy routing table number from interface name ${this.name}`);
    return null;
  }

  // ndppd only proxies NDP; some WAN-side gear instead relies on MLD snooping to learn an
  // address is reachable. mcproxy acts as a real MLD querier on the LAN side so those
  // listeners report properly, and relays that membership onto the WAN interface.
  async _writeMcproxyConfigFile(wanInterface, lanInterface, tableNum) {
    const confPath = `${mcproxyConfDir}/${lanInterface}.conf`;
    const content = [
      `protocol MLDv2;`,
      `pinstance "${lanInterface}"(${tableNum}): "${wanInterface}" ==> "${lanInterface}";`,
      ``
    ].join('\n');

    await fs.writeFileAsync(confPath, content).catch((err) => {
      this.log.error(`Failed to write mcproxy config ${confPath}`, err.message);
    });
    this.log.debug(`Written mcproxy config to ${confPath}`);
  }

  // just for readability
  _formatDuid(segment) {
    return segment.replace(/-/g,"").match(/.{1,2}/g).join(":")
  }

  _getDHClientConfigPath() {
    return `${r.getUserConfigFolder()}/dhclient/${this.name}.conf`;
  }

  // sourced by firerouter_dhclient@.service and handed to dhclient-script through dhclient -e,
  // this is what actually decides whether the NTP exit hooks may act on this interface
  _getDHClientEnvPath() {
    return `${r.getUserConfigFolder()}/dhclient/${this.name}.env`;
  }

  _getDHClientEnvContent() {
    return `FR_ALLOW_NTP=${this._allowNTPviaDHCP() ? 1 : 0}\n`;
  }

  _getDuidType(duid) {
    const prefix = duid.slice(0,5);
    let duidType = '';
    switch (prefix) {
      case '00:01':
        duidType = 'DUID-LLT';
        break;
      case '00:02':
        duidType = 'DUID-EN';
        break;
      case '00:03':
        duidType = 'DUID-LL';
        break;
      case '00:04':
        duidType = 'DUID-UUID';
        break;
      default:
        break;
    }
    return duidType;
  }

  // writes a DUID given in the config (validated by util.normalizeDuid), unless it is already in place
  async _setDuid(duid) {
    // remembers that the duid on disk is not this box's own, see _hasFixedDuid. marked even when
    // the duid is already in place: one generated from a cloned MAC can equal the one set here
    // without the mark the duid could never be replaced again, so it is not installed either
    const marked = await fs.writeFileAsync(this._getFixedDuidMarkerPath(), duid).then(() => true).catch((err) => {
      this.log.error(`Failed to mark the duid of ${this.name} as fixed`, err.message);
      return false;
    });
    if (!marked)
      return;
    const origDuid = await this._getDuid();
    if (origDuid === duid) {
      this.log.info(`${this.name} duid already set as`, duid);
      return;
    }
    if (!await this._writeDuid(`${origDuid}#fixed:${duid}`, duid))
      return;
    this.log.info(`set duid of ${this.name} from config`, duid);
    return duid;
  }

  _getFixedDuidMarkerPath() {
    return `${r.getRuntimeFolder()}/dhcpcd-${this.name}.duid_fixed`;
  }

  // true if the duid on disk was set from the config
  async _hasFixedDuid() {
    return fs.accessAsync(this._getFixedDuidMarkerPath()).then(() => true).catch(() => false);
  }

  async _clearFixedDuid() {
    const marker = this._getFixedDuidMarkerPath();
    await fs.unlinkAsync(marker).catch((err) => {
      if (err.code !== 'ENOENT')
        this.log.error(`Failed to remove ${marker}`, err.message);
    });
  }

  // records the change in redis and writes the duid dhcpcd reads; false if the write failed
  async _writeDuid(record, duid) {
    await this.saveDuidRecord(record);
    return exec(`echo ${duid} | sudo tee ${r.getRuntimeFolder()}/dhcpcd-${this.name}.duid`).then(() => true).catch((err) => {
      this.log.error(`Failed to write duid of ${this.name}`, err.message);
      return false;
    });
  }

  async _getDuid() {
    return await fs.readFileAsync(`${r.getRuntimeFolder()}/dhcpcd-${this.name}.duid`, {encoding: 'utf8'}).then(content => content.trim()).catch((err) => {
      this.log.info(`Cannot read current DUID ${r.getRuntimeFolder()}/dhcpcd-${this.name}.duid`, err.message);
    });
  }

  async _resetDuid(force=false) {
    this.log.debug("Resetting DUID");
    let duidType = 'DUID-UUID';
    const arch = await execFile("uname", ["-m"], {encoding: 'utf8'}).then(result => result.stdout.trim()).catch((err) => {
      this.log.error(`Failed to get architecture`, err.message);
      return null;
    });
    if (arch) {
      switch (arch) {
        case 'x86_64':
          break;
        case 'aarch64':
          duidType = 'DUID-LLT';
          break;
        default:
          break;
      }
    }
    return await this._genDuid(duidType, force);
  }

  // Generate DHCP Unique Identifier (DUID), see RFC8415
  async _genDuid(duidType, force=false) {
    this.log.debug("Generating DUID", this.name, duidType);
    let origDuid = await this._getDuid();
    if (origDuid && origDuid.length > 5) {
      this.log.debug("Found current DUID", origDuid);
      const origDuidType = this._getDuidType(origDuid);
      if (origDuidType == duidType && !force) {
        this.log.info(`${this.name} duid already generated as`, origDuid);
        return;
      }
    }
    let duid, ethMac;
    switch (duidType) {
      case 'DUID-LLT':
        // 00:01 DUID-Type (DUID-LLT), 00:01 hardware type (Ethernet)
        ethMac = await this.getLinkAddress();
        if (ethMac) {
          const ts = this._formatDuid(Math.floor(Date.now()/1000).toString(16));
          duid = `00:01:00:01:${ts}:${ethMac}`;
        } else {
          this.log.warn("cannot generate duid of type DUID-LLT, no ethernet address");
        }
        break;
      case 'DUID-EN':
        // TODO 00:02 DUID-Type (DUID-EN)
        break;
      case 'DUID-LL':
        // 00:03 DUID-Type (DUID-LL), 00:01 hardware type (Ethernet)
        ethMac = await this.getLinkAddress();
        if (ethMac) {
          duid = `00:03:00:01:${ethMac}`;
        } else {
          this.log.warn("cannot generate duid of type DUID-LL, no ethernet address");
        }
        break;
      case 'DUID-UUID':
        // 00:04 DUID-Type (DUID-UUID), DUID Based on UUID, see rfc6355
        const uuid = await this._genDuidUuid();
        if (uuid) {
          duid = '00:04:' + this._formatDuid(uuid);
        } else {
          this.log.warn("cannot generate duid of type DUID-UUID, no uuid");
        }
        break;
      default:
    }
    if (!duid) {
      this.log.warn("cannot generate duid of type", duidType);
      return;
    }
    // save previous duid in redis
    if (!await this._writeDuid(`${origDuid}#${duidType}:${duid}`, duid))
      return;
    this.log.info(`generate new duid for ${this.name}`, duid);
    return duid;
  }

  async _genDuidUuid() {
    const existUuid = await fs.readFileAsync(`${r.getRuntimeFolder()}/dhcpcd-${this.name}.duid_uuid`, {encoding: "utf8"}).then((content) => content.trim()).catch((err) => null);
    if (existUuid) {
      return existUuid;
    }

    const newUuid = uuidv4();
    await fs.writeFileAsync(`${r.getRuntimeFolder()}/dhcpcd-${this.name}.duid_uuid`, newUuid).catch((err) => {this.log.warn("fail to persistently save duid uuid", err.message)});
    return newUuid;
  }

  async saveDuidRecord(record){
    await rclient.zaddAsync(`duid_record_${this.name}`, Math.floor(new Date() / 1000), record);
    // keep latest records
    const count = await rclient.zcardAsync(`duid_record_${this.name}`);
    if (count > DUID_RECORD_MAX) {
      await rclient.zremrangebyrankAsync(`duid_record_${this.name}`, 0, count-DUID_RECORD_MAX-1);
    }
  }

  isStaticIP() {
    // either IPv4 or IPv6 is static
    if (this.networkConfig.ipv4 || (this.networkConfig.ipv4s && this.networkConfig.ipv4s.length > 0) || (this.networkConfig.ipv6 && this.networkConfig.ipv6.length > 0))
      return true;
    return false;
  }

  isDHCP() {
    if (this.networkConfig.dhcp || this.networkConfig.dhcp6)
      return true;
    return false;
  }

  _allowNTPviaDHCP() {
    return this.networkConfig.allowNTPviaDHCP === true;
  }

  // Keeping ntp-servers out of the parameter request list only avoids asking for it, it does not
  // stop a server that announces it anyway, so this is an optimization and not enforcement.
  // Enforcement is _getDHClientEnvPath() below, which dhclient-script reads.
  _overrideNTPoverDHCP(dhclientConf){
    // replace with ntp options
    if (this._allowNTPviaDHCP()){
      dhclientConf = dhclientConf.replace(/%NTP_SERVERS%/g, ", ntp-servers");
      dhclientConf = dhclientConf.replace(/%DHCP6_SNTP_SERVERS%/g, " dhcp6.sntp-servers,");
    } else {
      // replace with empty string
      dhclientConf = dhclientConf.replace(/%NTP_SERVERS%/g, "");
      dhclientConf = dhclientConf.replace(/%DHCP6_SNTP_SERVERS%/g, "");
    }
    return dhclientConf
  }

  // dhclient's own string escapes (\001, \x01) stay as typed, only what would end the string early
  // is escaped: an unescaped quote, and an odd run of backslashes at the end. Not _quotedPPPDWord,
  // pppd quotes with ' and has its own escape rules
  _quotedDHClientString(value) {
    // one linear pass, a regex over a long backslash run backtracks quadratically
    let out = "", run = 0;
    for (const c of String(value)) {
      if (c === "\\") { run++; out += c; continue; }
      if (c === '"' && run % 2 === 0) out += "\\";
      out += c;
      run = 0;
    }
    if (run % 2) out += "\\";
    return `"${out}"`;
  }

  _getDHClientSendOptions() {
    const lines = [];
    const dhcpOptions = this.networkConfig.dhcpOptions || {};
    for (const option of Object.keys(dhcpOptions)) {
      const value = dhcpOptions[option];
      // the key is written bare into the statement, anything else would start a statement of its own
      if (!/^[a-z0-9-]+(\.[a-z0-9-]+)?$/i.test(option)) {
        this.log.warn(`Skip dhcp option with invalid name on ${this.name}: ${option}`);
        continue;
      }
      if (DHCLIENT_SEND_FORMATS[option] === "uint32") {
        // dhclient wants a bare number here, a quoted one fails parsing and drops every option after it
        const n = util.toBoundedInt(value, 1, 4294967295);
        if (n === null) {
          this.log.warn(`Skip dhcp option ${option} with invalid value on ${this.name}: ${value}`);
          continue;
        }
        lines.push(`send ${option} ${n};`);
      } else {
        lines.push(`send ${option} ${this._quotedDHClientString(value)};`);
      }
    }
    return lines;
  }

  // dhclient statements of this interface besides the options it sends
  _getDHClientExtraStatements() {
    return [];
  }

  async applyIpSettings() {
    if (this.networkConfig.dhcp) {
      const dhcpOptions = this._getDHClientSendOptions().concat(this._getDHClientExtraStatements());
      let dhclientConf = await fs.readFileAsync(`${r.getFireRouterHome()}/etc/dhclient.conf.template`, {encoding: "utf8"});
      dhclientConf=this._overrideNTPoverDHCP(dhclientConf);
      // a function, so $& or $$ in an option value is written as typed
      dhclientConf = dhclientConf.replace(/%ADDITIONAL_OPTIONS%/g, () => dhcpOptions.join("\n"));
      await fs.writeFileAsync(this._getDHClientConfigPath(), dhclientConf);
      await fs.writeFileAsync(this._getDHClientEnvPath(), this._getDHClientEnvContent());
      // a lease announced from now on is the restarted client's
      this._dhclientRestartTs = Date.now();
      await execFile("sudo", ["systemctl", "restart", `firerouter_dhclient@${this.name}`]).catch((err) => {
        this.fatal(`Failed to enable dhclient on interface ${this.name}: ${err.message}`);
      });
    } else {
      if (this.networkConfig.ipv4 && _.isString(this.networkConfig.ipv4) || this.networkConfig.ipv4s && _.isArray(this.networkConfig.ipv4s)) {
        let ipv4Addrs = [];
        if (this.networkConfig.ipv4 && _.isString(this.networkConfig.ipv4))
          ipv4Addrs.push(this.networkConfig.ipv4);
        if (this.networkConfig.ipv4s && _.isArray(this.networkConfig.ipv4s))
          Array.prototype.push.apply(ipv4Addrs, this.networkConfig.ipv4s);
        ipv4Addrs = ipv4Addrs.filter((v, i, a) => a.indexOf(v) === i);
        for (const addr4 of ipv4Addrs) {
          await execFile("sudo", ["ip", "addr", "add", addr4, "dev", this.name]).catch((err) => {
            this.log.debug(`Failed to set ipv4 ${addr4} for interface ${this.name}: ${err.message}`);
          });
        }
      }
    }

    await this.applyIpv6Settings();
  }

  async applyDnsSettings() {
    if (this.isDHCP() || (this.networkConfig.nameservers && this.networkConfig.nameservers.length > 0) || (this.networkConfig.dns6Servers && this.networkConfig.dns6Servers.length > 0)) {
      // lstat, not access: older versions left a symlink into root-owned /run/resolvconf, and writing through it fails with EACCES
      await fs.lstatAsync(r.getInterfaceResolvConfPath(this.name)).then(() => {
        this.log.info(`Remove old resolv conf for ${this.name}`);
        return fs.unlinkAsync(r.getInterfaceResolvConfPath(this.name));
      }).catch((err) => {});
      // specified DNS nameservers supersedes those assigned by DHCP
      let dnsservers = [];
      if (this.networkConfig.nameservers && this.networkConfig.nameservers.length > 0 && this.networkConfig.nameservers.some(s => new Address4(s).isValid())) {
        dnsservers = this.networkConfig.nameservers.filter(s => new Address4(s).isValid());
      } else {
        dnsservers = await this.getOrigDNSNameservers();
      }

      // a zone id would ride along into the DNS route commands, only an interface name is let through
      if (this.networkConfig.dns6Servers && this.networkConfig.dns6Servers.some(s => util.isValidIPCidr(s, 6, true))) {
        dnsservers = dnsservers.concat(this.networkConfig.dns6Servers.filter(s => util.isValidIPCidr(s, 6, true)));
      } else {
        dnsservers = dnsservers.concat(await this.getOrigDNS6Nameservers());
      }
      if (dnsservers.length > 0) {
        let nameservers = dnsservers.map((nameserver) => `nameserver ${nameserver}`).join("\n") + "\n";
        await fs.writeFileAsync(r.getInterfaceResolvConfPath(this.name), nameservers);
      } else {
        const dns = await this.getOrigDNSNameservers();
        const dns6 = await this.getOrigDNS6Nameservers();
        dns.push(...dns6);
        const content = dns.map((nameserver) => `nameserver ${nameserver}`).join("\n") + "\n";
        await fs.writeFileAsync(r.getInterfaceResolvConfPath(this.name), content);
      }
    }
  }

  async changeRoutingTables() {
    // if dhcp/dhcp6 is set, dhclient/dhcpcd6 should take care of local and default routing table
    if (this.networkConfig.ipv4 && _.isString(this.networkConfig.ipv4) || this.networkConfig.ipv4s && _.isArray(this.networkConfig.ipv4s)) {
      let ipv4Addrs = [];
      if (this.networkConfig.ipv4 && _.isString(this.networkConfig.ipv4))
        ipv4Addrs.push(this.networkConfig.ipv4);
      if (this.networkConfig.ipv4s && _.isArray(this.networkConfig.ipv4s))
        Array.prototype.push.apply(ipv4Addrs, this.networkConfig.ipv4s);
      ipv4Addrs = ipv4Addrs.filter((v, i, a) => a.indexOf(v) === i);
      for (const addr4 of ipv4Addrs) {
        const addr = new Address4(addr4);
        if (!addr.isValid())
          this.fatal(`Invalid ipv4 address ${addr4} for ${this.name}`);
        const networkAddr = addr.startAddress();
        const cidr = `${networkAddr.correctForm()}/${addr.subnetMask}`;
        await routing.addRouteToTable(cidr, null, this.name, `${this.name}_local`).catch((err) => {});
        await routing.addRouteToTable(cidr, null, this.name, `${this.name}_default`).catch((err) => {});
      }
    }
    if (this.networkConfig.ipv6 && (_.isString(this.networkConfig.ipv6) || _.isArray(this.networkConfig.ipv6))) {
      const ipv6Addrs = _.isString(this.networkConfig.ipv6) ? [this.networkConfig.ipv6] : this.networkConfig.ipv6;
      for (const addr6 of ipv6Addrs) {
        const addr = new Address6(addr6);
        if (!addr.isValid())
          this.fatal(`Invalid ipv6 address ${addr6} for ${this.name}`);
        const networkAddr = addr.startAddress();
        const cidr = `${networkAddr.correctForm()}/${addr.subnetMask}`;
        await routing.addRouteToTable(cidr, null, this.name, `${this.name}_local`, null, 6).catch((err) => {});
        await routing.addRouteToTable(cidr, null, this.name, `${this.name}_default`, null, 6).catch((err) => {});
      }
    }
    if (this.networkConfig.ipv6DelegateFrom) {
      // read delegated sub prefixes from cache file
      const prefixes = await fs.readFileAsync(`${r.getInterfacePDCacheDirectory(this.networkConfig.ipv6DelegateFrom)}/${this.name}`, {encoding: 'utf8'}).then((content) => content.trim().split('\n').filter(l => l.length > 0)).catch((err) => {
        this.log.error(`Failed to read sub prefixes for ${this.name}`, err.message);
        return [];
      });
      for (const prefix of prefixes) {
        const addr = new Address6(prefix);
        if (!addr.isValid()) {
          this.log.error(`Invalid sub-prefix ${prefix} for ${this.name}`);
        } else {
          const networkAddr = addr.startAddress();
          const cidr = `${networkAddr.correctForm()}/${addr.subnetMask}`;
          await routing.addRouteToTable(cidr, null, this.name, `${this.name}_local`, null, 6).catch((err) => {});
          await routing.addRouteToTable(cidr, null, this.name, `${this.name}_default`, null, 6).catch((err) => {});
        }
      }
    } else if (this.networkConfig.ipv6PassthroughFrom) {
      const prefix64Upper = await this._getIpv6PassthroughPrefix64Upper();
      if (prefix64Upper) {
        const prefix = `${prefix64Upper}::/64`;
        const rt = `${this.networkConfig.ipv6PassthroughFrom}_local`;
        await routing.removeRouteFromTable(`${prefix}`, null, this.name, null, 6).catch((err) => {
          this.log.warn(`Failed to del IPv6 route ${prefix} on ${this.name}`, err.message);
        });
        // metric 1 so this wins over the WAN's own on-link route for the same /64 in rt
        await routing.addRouteToTable(`${prefix}`, null, this.name, rt, 1, 6).catch((err) => {
          this.log.warn(`Failed to add IPv6 route ${prefix} to ${rt}`, err.message);
        });
      }
    }
    if (this.networkConfig.gateway) {
      await routing.addRouteToTable("default", this.networkConfig.gateway, this.name, `${this.name}_default`).catch((err) => {});
    }
    if (this.isWAN()) {
      // add an unreachable route with lower preference in routing table to prevent traffic from falling through to other WAN's routing table
      await routing.addRouteToTable("default", null, null, `${this.name}_default`, 65536, 4, false, "unreachable").catch((err) => {});
      await routing.addRouteToTable("default", null, null, `${this.name}_default`, 65536, 6, false, "unreachable").catch((err) => {});
    }
    if (this.networkConfig.gateway6) {
      await routing.addRouteToTable("default", this.networkConfig.gateway6, this.name, `${this.name}_default`, null, 6).catch((err) => {});
    }
    if (this.isWAN()) {
      // considered as WAN interface, accessbile to "wan_routable"
      await Promise.all([
        routing.createPolicyRoutingRule("all", this.name, routing.RT_WAN_ROUTABLE, 5001).catch((err) => {}),
        routing.createPolicyRoutingRule("all", this.name, routing.RT_WAN_ROUTABLE, 5001, null, 6).catch((err) => {}),
      ]);
    }
    if (this.isLAN()) {
      // considered as LAN interface, add to "lan_routable" and "wan_routable"
      if (this.networkConfig.ipv4 && _.isString(this.networkConfig.ipv4) || this.networkConfig.ipv4s && _.isArray(this.networkConfig.ipv4s)) {
        let ipv4Addrs = [];
        if (this.networkConfig.ipv4 && _.isString(this.networkConfig.ipv4))
          ipv4Addrs.push(this.networkConfig.ipv4);
        if (this.networkConfig.ipv4s && _.isArray(this.networkConfig.ipv4s))
          Array.prototype.push.apply(ipv4Addrs, this.networkConfig.ipv4s);
        ipv4Addrs = ipv4Addrs.filter((v, i, a) => a.indexOf(v) === i);
        for (const addr4 of ipv4Addrs) {
          const addr = new Address4(addr4);
          if (!addr.isValid())
            this.fatal(`Invalid ipv4 address ${addr4} for ${this.name}`);
          const networkAddr = addr.startAddress();
          const cidr = `${networkAddr.correctForm()}/${addr.subnetMask}`;
          await routing.addRouteToTable(cidr, null, this.name, routing.RT_WAN_ROUTABLE).catch((err) => {});
          if (this.networkConfig.isolated !== true) {
            // routable to/from other routable lans
            await routing.addRouteToTable(cidr, null, this.name, routing.RT_LAN_ROUTABLE).catch((err) => {});
          }
        }
      }
      if (this.networkConfig.ipv6 && (_.isString(this.networkConfig.ipv6) || _.isArray(this.networkConfig.ipv6))) {
        const ipv6Addrs = _.isString(this.networkConfig.ipv6) ? [this.networkConfig.ipv6] : this.networkConfig.ipv6;
        for (const addr6 of ipv6Addrs) {
          const addr = new Address6(addr6);
          if (!addr.isValid())
            this.fatal(`Invalid ipv6 address ${addr6} for ${this.name}`);
          const networkAddr = addr.startAddress();
          const cidr = `${networkAddr.correctForm()}/${addr.subnetMask}`;
          await routing.addRouteToTable(cidr, null, this.name, routing.RT_WAN_ROUTABLE, null, 6).catch((err) => {});
          if (this.networkConfig.isolated !== true) {
            await routing.addRouteToTable(cidr, null, this.name, routing.RT_LAN_ROUTABLE, null, 6).catch((err) => {});
          }
        }
      }
      if (this.networkConfig.ipv6DelegateFrom) {
        // read delegated sub prefixes from cache file
        const prefixes = await fs.readFileAsync(`${r.getInterfacePDCacheDirectory(this.networkConfig.ipv6DelegateFrom)}/${this.name}`, {encoding: 'utf8'}).then((content) => content.trim().split('\n').filter(l => l.length > 0)).catch((err) => {
          this.log.error(`Failed to read sub prefixes for ${this.name}`, err.message);
          return [];
        });
        for (const prefix of prefixes) {
          const addr = new Address6(prefix);
          if (!addr.isValid()) {
            this.log.error(`Invalid sub-prefix ${prefix} for ${this.name}`);
          } else {
            const networkAddr = addr.startAddress();
            const cidr = `${networkAddr.correctForm()}/${addr.subnetMask}`;
            await routing.addRouteToTable(cidr, null, this.name, routing.RT_WAN_ROUTABLE, null, 6).catch((err) => {});
            if (this.networkConfig.isolated !== true) {
              await routing.addRouteToTable(cidr, null, this.name, routing.RT_LAN_ROUTABLE, null, 6).catch((err) => {});
            }
          }
        }
      }
      if (this.networkConfig.isolated !== true) {
        await routing.createPolicyRoutingRule("all", this.name, routing.RT_LAN_ROUTABLE, 5002).catch((err) => {});
        await routing.createPolicyRoutingRule("all", this.name, routing.RT_LAN_ROUTABLE, 5002, null, 6).catch((err) => {});
      }
    }
  }

  async resetConnmark() {
    // reset first bit of connmark to make packets of established connections go through iptables filter again
    await execFile("sudo", ["conntrack", "-U", "-m", "0x00000000/0x80000000"]).catch((err) => {});
    await execFile("sudo", ["conntrack", "-U", "-f", "ipv6", "-m", "0x00000000/0x80000000"]).catch((err) => {});
  }

  async updateRouteForDNS() {
    await this._removeOldRouteForDNS();
    const dns4 = await this.getDns4Nameservers();
    const dns6 = await this.getRoutableDns6Nameservers();
    const gateway = await routing.getInterfaceGWIP(this.name, 4);
    const gateway6 = await routing.getInterfaceGWIP(this.name, 6);
    if (_.isArray(dns4) && dns4.length > 0 && gateway) {
      for (const dnsIP of dns4) {
        if (dnsIP === gateway) continue;
        await routing.addRouteToTable(dnsIP, gateway, this.name, `${this.name}_default`, null, 4, true)
                      .then(()=>{this._updateDnsRouteCache(dnsIP, gateway, this.name, `${this.name}_default`, 4);})
                      .catch((err) => {});
      }
    }
    if (_.isArray(dns6) && dns6.length > 0 && gateway6) {
      for (const dnsIP of dns6) {
        if (dnsIP === gateway6) continue;
        await routing.addRouteToTable(dnsIP, gateway6, this.name, `${this.name}_default`, null, 6, true)
                      .then(()=>{this._updateDnsRouteCache(dnsIP, gateway6, this.name, `${this.name}_default`, 6);})
                      .catch((err) => {});
      }
    }
  }

  async _removeOldRouteForDNS() {
    // remove Old DNS specific routes
    if (_.isObject(this._dnsRoutes)) {
      for (const inf of Object.keys(this._dnsRoutes)) {
        for (const dnsRoute of this._dnsRoutes[inf]) {
          await routing.removeRouteFromTable(dnsRoute.dest, dnsRoute.gw, dnsRoute.viaIntf, dnsRoute.tableName ? dnsRoute.tableName :"main", dnsRoute.af).catch((err) => { });
        }
      }
    } 
    this._dnsRoutes = {}
  }

  _updateDnsRouteCache(dnsIP, gw, viaIntf, tableName="main", af=4) {
    if (!this._dnsRoutes){
      this._dnsRoutes = {}
    }
    if (!this._dnsRoutes[viaIntf]) {
      this._dnsRoutes[viaIntf] = [];
    }
    for (const dns of this._dnsRoutes[viaIntf]) {
      if (dns.dest == dnsIP && dns.gw == gw && dns.viaIntf == viaIntf && dns.tableName == tableName) {
        // ensure no duplicates
        return;
      }
    }
    this._dnsRoutes[viaIntf].push({dest: dnsIP, gw: gw, viaIntf: viaIntf, tableName: tableName, af:af});
  }

  
  async unmarkOutputConnection(rtid) {
    if (_.isArray(this._srcIPs)) {
      for (const ip4Addr of this._srcIPs) {
        await exec(wrapIptables(`sudo iptables -w -t mangle -D FR_OUTPUT -s ${ip4Addr} -m conntrack --ctdir ORIGINAL -m mark --mark 0x0/0xffff -j MARK --set-xmark ${rtid}/${routing.MASK_ALL}`)).catch((err) => {
          this.log.error(`Failed to remove outgoing MARK rule for WAN interface ${this.name} ${ip4Addr}`, err.message);
        });
      }
    }
    this._srcIPs = [];
  }

  async markOutputConnection() {
    if (!this.isWAN())
      return;
    const ip4s = await this.getIPv4Addresses();
    const rtid = await routing.createCustomizedRoutingTable(`${this.name}_default`);
    if (ip4s && rtid) {
      if (!_.isEmpty(this._srcIPs))
        await this.unmarkOutputConnection(rtid);
      const srcIPs = [];
      for (const ip4 of ip4s) {
        const ip4Addr = ip4.split('/')[0];
        await exec(wrapIptables(`sudo iptables -w -t mangle -A FR_OUTPUT -s ${ip4Addr} -m conntrack --ctdir ORIGINAL -m mark --mark 0x0/0xffff -j MARK --set-xmark ${rtid}/${routing.MASK_ALL}`)).catch((err) => {
          this.log.error(`Failed to add outgoing MARK rule for WAN interface ${this.name} ${ip4Addr}`, err.message);
        });
        srcIPs.push(ip4Addr);
      }
      this._srcIPs = srcIPs;
    }
  }

  hasHardwareAddress() {
    return true;
  }

  async setHardwareAddress() {
    if (!this.hasHardwareAddress())
      return;
    if(!this.networkConfig.enabled) {
      await this.resetHardwareAddress();
      return;
    }

    if(!this.networkConfig.hwAddr) {
      await this.resetHardwareAddress();
      return;
    }

    this.log.info(`Setting hwaddr of iface ${this.name} to`, this.networkConfig.hwAddr);
    await platform.setHardwareAddress(this.name, this.networkConfig.hwAddr);
  }

  async resetHardwareAddress() {
    if (!this.hasHardwareAddress())
      return;
    await platform.resetHardwareAddress(this.name, this.networkConfig);
  }

  getDefaultMTU() {
    return null;
  }

  async getMTU() {
    return fs.readFileAsync(`/sys/class/net/${this.name}/mtu`, {encoding: "utf8"}).then(result => Number(result.trim())).catch((err) => {
      this.log.error(`Failed to get MTU of ${this.name}`, err.message);
      return null;
    });
  }

  async setMTU() {
    const mtu = this.networkConfig.mtu || this.getDefaultMTU();
    const currentMTU = await this.getMTU();
    if (mtu && mtu !== currentMTU)
      await platform.setMTU(this.name, mtu);
  }

  async setSysOpts() {
    if (this.networkConfig.sysOpts) {
      // sysfs links such as device/ and subsystem/ lead out of the interface's directory, so compare resolved paths
      const base = await fs.realpathAsync(`/sys/class/net/${this.name}`).catch(() => null);
      for (const key of Object.keys(this.networkConfig.sysOpts)) {
        const value = this.networkConfig.sysOpts[key];
        const file = base && await fs.realpathAsync(`/sys/class/net/${this.name}/${key}`).catch(() => null);
        if (!file || !file.startsWith(`${base}/`)) {
          this.log.error(`Invalid or missing sys opt ${key} of ${this.name}, ignore`);
          continue;
        }
        // the script text is fixed, value and path are passed as positional args so a shell never parses them
        await execFile("sudo", ["bash", "-c", 'echo "$1" > "$2"', "bash", String(value), file]).catch((err) => {
          this.log.error(`Failed to set sys opt ${key} of ${this.name} to ${value}`, err.message);
        });
      }
    }
  }

  async apply() {
    if (!this.networkConfig) {
      this.fatal(`Network config for ${this.name} is not set`);
      return;
    }

    if (this.networkConfig.allowHotplug === true && platform.isHotplugSupported(this.name)) {
      const ifRegistered = await this.isInterfacePresent();
      if (!ifRegistered && !this.getBaseIntf()) {
        this.log.warn(`Interface ${this.name} is not present yet, defer applying config until it is hotplugged`);
        return;
      }
    }

    const ifCreated = await this.createInterface();
    if (!ifCreated) {
      this.log.warn(`Unable to create interface ${this.name}`);
      return;
    }

    await this.prepareEnvironment();

    await this.interfaceUpDown();

    if (!this.networkConfig.enabled)
      return;

    await this.setHardwareAddress();

    await this.setMTU();

    await this.applyIpSettings();

    await this.applyDnsSettings();

    await this.changeRoutingTables();

    await this.resetConnmark();

    if (this.isWAN()) {
      this._wanStatus = {};
      this._wanConnState = this._wanConnState || { ready: true, successCount: OFF_ON_THRESHOLD - 1, failureCount: 0 };
      // the next wan conn check event will determine the 'ready' state
      this._wanConnState.successCount = OFF_ON_THRESHOLD - 1;
      this._wanConnState.failureCount = ON_OFF_THRESHOLD - 1;

      this.setPendingTest(true);

      await this.updateRouteForDNS();

      await this.markOutputConnection();
    }

    await this.setSysOpts();
  }

  async _getSysFSClassNetValue(key) {
    return this._getSysFSClassNetValueOf(this.name, key);
  }

  async _getSysFSClassNetValueOf(intf, key) {
    const file = `/sys/class/net/${intf}/${key}`;
    return fs.readFileAsync(file, "utf8").then(content => content.trim()).catch((err) => {
      this.log.debug(`Failed to get ${key} of ${intf}`, err.message);
      return null;
    });
  }

  getWANConnState() {
    const result = _.pick(Object.assign({}, this._wanConnState), "ready");
    result.pendingTest = this._pendingTest || false;
    result.active = false;
    result.inUse = false;
    const routingPlugin = pl.getPluginInstance("routing", "global");
    if (routingPlugin) {
      const state = routingPlugin.getWANConnState(this.name);
      if (state){
        result.active = state.active || false;
        result.inUse = state.inUse || false;
        if (state.backup)
          result.backup = true;
      }
    }
    return result;
  }

  async getDNSNameservers() {
    const dns = await fs.readFileAsync(r.getInterfaceResolvConfPath(this.name), {encoding: "utf8"}).then(content => content.trim().split("\n").filter(line => line.startsWith("nameserver")).map(line => line.replace("nameserver", "").trim())).catch((err) => null);
    return dns;
  }

  async getOrigDNSNameservers() {
    const dns = await fs.readFileAsync(this._getResolvConfFilePath(), {encoding: "utf8"}).then(content => content.trim().split("\n").filter(line => line.startsWith("nameserver")).map(line => line.replace("nameserver", "").trim())).catch((err) => null);
    return dns || [];
  }

  async getDns4Nameservers() {
    const dns = await this.getDNSNameservers() || [];
    return dns.filter(i => new Address4(i).isValid());
  }

  async getDns6Nameservers() {
    if (!this.isIPv6Enabled()) return [];
    const dns = await this.getDNSNameservers() || [];
    return dns.filter(i => new Address6(i).isValid());
  }

  async getRoutableDns6Nameservers() {
    const dns = await this.getDns6Nameservers();
    return dns.filter(i => !new Address6(i).isLinkLocal());
  }

  async getOrigDNS6Nameservers() {
    if (!this.isIPv6Enabled()) return [];
    const dns6 = await fs.readFileAsync(this._getDhcpcdFilePath(), { encoding: "utf8" }).then(content => content.trim().split("\n").filter(line => line.startsWith("nameserver")).map(line => line.replace("nameserver", "").trim())).catch((err) => []) || [];
    const dns6Ra = await fs.readFileAsync(this._getDhcpcdRaFilePath(), { encoding: "utf8" }).then(content => content.trim().split("\n").filter(line => line.startsWith("nameserver")).map(line => line.replace("nameserver", "").trim())).catch((err) => []) || [];
    return _.uniq([...dns6, ...dns6Ra]) || [];
  }

  async getPrefixDelegations() {
    return this._readDelegatedPrefixes(this.name);
  }

  async getRoutableSubnets() {
    return null;
  }

  async getIPv4Addresses() {
    if (!_.get(this.networkConfig, "enabled", false))
      return null;
    // if there is static ipv4 config, directly return it to reduce overhead of invoking ip command
    const staticIpv4s = {};
    if (_.isArray(this.networkConfig.ipv4s) && !_.isEmpty(this.networkConfig.ipv4s))
      for (const ip4 of this.networkConfig.ipv4s)
        staticIpv4s[ip4] = 1;
    if (_.isString(this.networkConfig.ipv4))
      staticIpv4s[this.networkConfig.ipv4] = 1;
    if (!_.isEmpty(staticIpv4s))
      return Object.keys(staticIpv4s);
    let ip4s = await exec(`ip addr show dev ${this.name} | awk '/inet /' | awk '{print $2}'`, {encoding: "utf8"}).then((result) => result.stdout.trim()).catch((err) => null) || null;
    if (ip4s)
      ip4s = ip4s.split("\n").filter(l => l.length > 0).map(ip => ip.includes("/") ? ip : `${ip}/32`);
    return ip4s;
  }

  async getIPv6Addresses() {
    if (!_.get(this.networkConfig, "enabled", false))
      return null;
    // there may be link-local ipv6 on interface, which is not available in static ipv6 config,
    // always try to get ipv6 addresses from ip addr output
    let ip6s = await execFile("ip", ["addr", "show", "dev", this.name], {encoding: "utf8"})
      .then(result => result.stdout.trim() || null).catch(err => null);
    if (!ip6s) return null;

    ip6s = ip6s.split("\n").filter(l => l.length > 0 && l.includes("inet6 "))
    // a protection for massive number of IPs
    // once number of IPs exceeds the threshold, no longer guarantee everything works in Firewalla
    // but this should not cause any disaster
    if (ip6s.length > IP6_NUM_DISCARD_DEPRECATED)
      ip6s = ip6s.filter(l => !l.includes("deprecated"));
    if (ip6s.length > IP6_NUM_MAX)
      ip6s = ip6s.slice(0, IP6_NUM_MAX);
    ip6s = ip6s.map(l => l.trim().split(" ")[1]);
    return ip6s;
  }

  isIPv6ULA(ip) {
    if (!ip) return false;
    const normalized = ip.toLowerCase();
    return normalized.startsWith('fc') || normalized.startsWith('fd');
  }

  async getRoutableIPv6Addresses() {
    const ip6s = await this.getIPv6Addresses();
    if(_.isEmpty(ip6s)) {
      return ip6s;
    }

    return ip6s.filter((ip6) => !ip.isPrivate(ip6) || this.isIPv6ULA(ip6));
  }

  async getHardwareAddress() {
    const addr = await execFile("cat", [`/sys/class/net/${this.name}/address`]).then((result) => result.stdout.trim() || null).catch((err) => null);
    return addr;
  }

  async getLinkAddress() {
    const addr = await execFile("cat", [`/sys/class/net/${this.name}/address`]).then((result) => result.stdout.trim() || null).catch((err) => {
      this.log.error(`Failed to get hardware address of ${this.name}`, err.message);
    });
    return addr;
  }

  async gatewayReachable() {
    const gw = await routing.getInterfaceGWIP(this.name);
    if (!gw)
      return false;
    if (!this.hasHardwareAddress())
      return false;
    const lines = await fs.readFileAsync("/proc/net/arp", {encoding: "utf8"}).then((data) => data.trim().split("\n")).catch((err) => {return [];});
    for (const line of lines) {
      const [ ip, /* type */, flags, mac, /* mask */, intf ] = line.replace(/ [ ]*/g, ' ').split(' ');
      if (ip === gw && intf === this.name && flags === "0x2" && mac !== "00:00:00:00:00:00")
        return true;
    }
    return false;
  }

  // use a dedicated carrier state for fast processing
  async carrierState() {
    const state = await this._getSysFSClassNetValue("carrier");
    return state;
  }

  async operstateState() {
    const state = await this._getSysFSClassNetValue("operstate");
    return state;
  }

  async linkSpeed() {
    const speed = Number(await this._getSysFSClassNetValue("speed"));
    return !isNaN(speed) ? speed : 0;
  }

  // is the interface physically ready to connect
  async readyToConnect() {
    const carrierState = await this.carrierState();
    return carrierState === "1";
  }

  async checkHttpStatus(defaultTestURL = "https://check.firewalla.com", defaultExpectedCode = 204, expectedContent = null) {
    if (!this.isWAN()) {
      this.log.error(`${this.name} is not a wan, checkHttpStatus is not supported`);
      return null;
    }

    this.isHttpTesting = this.isHttpTesting || {};

    if(this.isHttpTesting[defaultTestURL]) {
      this.log.info("last round of http testing is not finished yet, this round is skipped.");
      return null;
    }

    // resolve the effective url, not the default one. everything below describes a single target:
    // the dns lookup pins it to this wan and curl --resolve feeds that answer back, so if the
    // hostname came from the default while the url came from the override, curl would ignore
    // --resolve and do an ordinary lookup instead of the wan specific one
    const extraConf = this.networkConfig && this.networkConfig.extra;
    // the hostname is a dig operand in getDNSResult below, and execFile keeps it out of a shell but
    // does not stop dig reading a value like "-felection" as an option. both candidates are caller
    // supplied - the connectivity API passes its httpSites through as defaultTestURL - so the
    // fallback has to clear the same bar as the override, and there is nothing left to test if it
    // does not
    const usableURL = (parsed) => parsed && parsed.hostname && util.isValidDNSName(parsed.hostname)
      && (parsed.protocol === "http:" || parsed.protocol === "https:");
    let testURL = (extraConf && extraConf.httpTestURL) || defaultTestURL;
    let u = url.parse(testURL);
    if (!usableURL(u)) {
      this.log.error(`invalid http test url on ${this.name}:`, testURL);
      testURL = defaultTestURL;
      u = url.parse(testURL);
      if (!usableURL(u)) {
        this.log.error(`invalid default http test url on ${this.name}:`, testURL);
        return null;
      }
    }
    const hostname = u.hostname;
    const protocol = u.protocol;
    const port = u.port || protocol === "http:" && 80 || protocol === "https:" && 443;

    if(!hostname || !port) {
      this.log.error("invalid test url:", testURL);
      return null;
    }

    this.isHttpTesting[defaultTestURL] = true;

    const dnsResult = await this.getDNSResult(hostname).catch((err) => false);
    if(!dnsResult) {
      this.log.error("failed to resolve dns on domain", hostname, 'on', this.name);
      delete this.isHttpTesting[defaultTestURL];
      return null;
    }

    const expectedCode = (extraConf && extraConf.expectedCode) || defaultExpectedCode;
    // the body, when checked, comes back on stdout ahead of the write-out line. The upstream network
    // decides its size, so maxBuffer kills curl past the cap, --max-filesize misses unsized bodies on old curl
    let oversized = false;
    // testURL is caller supplied, pass argv so its path and query cannot reach a shell
    const output = await execFile("curl", ["-ksq", "-m3",
      "--resolve", `${hostname}:${port}:${dnsResult}`, "--interface", this.name,
      "-o", expectedContent ? "-" : "/dev/null", "-w", "\n%{http_code},%{redirect_url}", testURL],
      { maxBuffer: HTTP_CHECK_MAX_OUTPUT }
    ).then(output => output.stdout).catch((err) => {
      if (expectedContent && err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
        this.log.warn(`${testURL} on ${this.name} sent more than ${HTTP_CHECK_MAX_OUTPUT} bytes`);
        oversized = true;
        return "";
      }
      this.log.error(`Failed to check http status on ${this.name} from ${testURL}`, err.message);
      return null;
    });

    delete this.isHttpTesting[defaultTestURL];

    if (output === null)
      return null;
    const sep = output.lastIndexOf("\n");
    const [statusCode, redirectURL] = output.slice(sep + 1).trim().split(',', 2);
    if (!statusCode && !oversized)
      return null;

    const result = {
      testURL,
      statusCode: !isNaN(statusCode) ? Number(statusCode) : statusCode,
      redirectURL: redirectURL,
      expectedCode: !isNaN(expectedCode) ? Number(expectedCode) : expectedCode,
      ts: Math.floor(new Date() / 1000)
    };

    if (expectedContent) {
      result.contentMismatch = oversized || output.slice(0, Math.max(sep, 0)) !== expectedContent;
      if (result.contentMismatch && !result.redirectURL) { // HTTP request is redirected without using HTTP redirect, maybe from IP layer redirection
        result.statusCode = 302;
        result.redirectURL = testURL;
      }
    }

    if(this._wanStatus) {
      this._wanStatus.http = result;
    }

    // keep bluetooth up if status code is 3xx
    if(result.statusCode >= 300 && result.statusCode < 400) {
      // whoever checked, a check of this interface that found no portal before no longer holds
      this.noteStateChange();
      this.log.info(`looks like ${this.name} has captive on, sending bluetooth control message...`);
      await pclient.publishAsync(Message.MSG_FIRERESET_BLUETOOTH_CONTROL, "1").catch((err) => {});
      await this._onCaptivePortal(true);
    } else if (result.statusCode >= 200 && result.statusCode < 300) {
      await this._onCaptivePortal(false);
    }

    return result;
  }

  async _onCaptivePortal(detected) {
    await this._setOSIException(detected);
    // until firemain brings the VPN clients up, their dns confs send queries into a tunnel that is
    // down, so the portal could not be resolved. Leaking that DNS to the WAN is the accepted cost
    if (detected && !await this._isFireMainStarted()) {
      const DNSPlugin = require('../dns/dns_plugin.js');
      await DNSPlugin.removeVPNClientDnsConfs();
    }
  }

  async _isFireMainStarted() {
    return fs.accessAsync(FIREMAIN_TOUCH_FILE).then(() => true).catch(() => false);
  }

  // OSI drops kill-switch devices at boot, which would keep the one that has to log in to the
  // captive portal away from it. Let new connections out of this wan, and DNS to the box, skip OSI
  // while the portal is up. A failure leaves OSI in place, the pre-existing behaviour
  async _setOSIException(on) {
    const op = on ? "add" : "del";
    const entries = [
      ["osi_exception_set", `0.0.0.0/1,${this.name}`], ["osi_exception_set", `128.0.0.0/1,${this.name}`],
      ["osi_exception_set6", `::/1,${this.name}`], ["osi_exception_set6", `8000::/1,${this.name}`],
      // DNS to the box has no outgoing wan, so this knob is shared by all wans. Another wan still behind
      // a portal adds it back on its next check
      ["osi_dns_exception_knob", "0.0.0.0/1"], ["osi_dns_exception_knob", "128.0.0.0/1"],
      ["osi_dns_exception_knob6", "::/1"], ["osi_dns_exception_knob6", "8000::/1"],
    ];
    for (const [set, entry] of entries) {
      // re-adding with an explicit timeout pushes the expiry out while the portal is still detected
      const args = ["ipset", op, "-!", set, entry].concat(on ? ["timeout", String(OSI_EXCEPTION_TIMEOUT)] : []);
      await execFile("sudo", args).catch((err) => {
        this.log.error(`Failed to ${op} OSI exception ${entry} in ${set} on ${this.name}`, err.message);
      });
    }
  }

  getWanStatus() {
    return this._wanStatus;
  }

  async checkWanConnectivity(defaultPingTestIP = ["1.1.1.1", "8.8.8.8", "9.9.9.9"], defaultPingTestCount = 8, defaultPingSuccessRate = 0.5, defaultDnsTestDomain = "github.com", forceExtraConf = {}, sendEvent = false) {
    if (!this.isWAN()) {
      this.log.error(`${this.name} is not a wan, checkWanConnectivity is not supported`);
      return null;
    }
    const failures = [];
    let active = true;
    let carrierResult = null;
    let pingResult = null;
    // whether any ping target answered any probe, null when no ping measured it (not run, or the interface is not ready)
    let pingReplied = null;
    let needFallbackCheck = false;
    let dnsResult = false; // avoid sending null to app/web
    const extraConf = Object.assign({}, this.networkConfig && this.networkConfig.extra, forceExtraConf);
    let pingTestIP = defaultPingTestIP;
    if (extraConf && _.isArray(extraConf.pingTestIP)) {
      const ips = extraConf.pingTestIP.filter(ip => new Address4(ip).isValid());
      if (!_.isEmpty(ips))
        pingTestIP = ips;
    }
    // both are interpolated into the ping command below, take the override only if it is a sane number
    let pingTestCount = (extraConf && Number.isInteger(Number(extraConf.pingTestCount))
      && Number(extraConf.pingTestCount) > 0 && Number(extraConf.pingTestCount) <= 100
      && Number(extraConf.pingTestCount)) || defaultPingTestCount;
    let pingTestTimeout = (extraConf && Number.isInteger(Number(extraConf.pingTestTimeout))
      && Number(extraConf.pingTestTimeout) > 0 && Number(extraConf.pingTestTimeout) <= 60
      && Number(extraConf.pingTestTimeout)) || 3;
    const pingTestEnabled = extraConf && extraConf.hasOwnProperty("pingTestEnabled") ? extraConf.pingTestEnabled : true;
    const dnsTestEnabled = extraConf && extraConf.hasOwnProperty("dnsTestEnabled") ? extraConf.dnsTestEnabled : true;
    const wanName = this.networkConfig && this.networkConfig.meta && this.networkConfig.meta.name;
    const wanUUID = this.networkConfig && this.networkConfig.meta && this.networkConfig.meta.uuid;
    if (_.isString(pingTestIP))
      pingTestIP = [pingTestIP];
    if (pingTestIP.length > 3) {
      this.log.warn(`Number of ping test target is greater than 3 on ${this.name}, will only use the first 3 for testing`);
      pingTestIP = pingTestIP.slice(0, 3);
    }
    const pingSuccessRate = (extraConf && extraConf.pingSuccessRate) || defaultPingSuccessRate;
    const dnsTestDomain = (extraConf && extraConf.dnsTestDomain && validator.isFQDN(extraConf.dnsTestDomain)) ? extraConf.dnsTestDomain : defaultDnsTestDomain;
    const forceState = (extraConf && extraConf.forceState) || undefined;

    const carrierState = await this.carrierState();
    const operstateState = await this.operstateState();
    const r2c = await this.readyToConnect();
    if (!r2c) {
      this.log.warn(`Interface ${this.name} is not ready, carrier ${carrierState}, operstate ${operstateState}, directly mark as non-active`);
      active = false;
      carrierResult = false;
      failures.push({type: "carrier"});
    } else
      carrierResult = true;

    if (active && pingTestEnabled) {
      // no need to use Promise.any as ping test time for each target is the same
      // there is a way to optimize this is use spawn instead of exec to monitor number of received in real-time
      const rtid = await this._getRtId();
      await Promise.all(pingTestIP.map(async (ip) => {
        let cmd = `sudo ping -n -q -m ${rtid} -c ${pingTestCount} -W ${pingTestTimeout} -i 1 ${ip} | grep "received" | awk '{print $4}'`;
        return exec(cmd).then((result) => {
          const received = (result && result.stdout) ? Number(result.stdout.trim()) : 0;
          const passed = received >= pingTestCount * pingSuccessRate;
          if (passed) {
            if (sendEvent)
              era.addStateEvent(EventConstants.EVENT_PING_STATE, this.name+"-"+ip, 0, {
                "wan_test_ip":ip,
                "wan_intf_name":wanName,
                "wan_intf_uuid":wanUUID,
                "ping_test_count":pingTestCount,
                "success_rate":received / pingTestCount
              });
            return PING_RESULT_SUCCESS;
          }
          this.log.warn(`Failed to pass ping test to ${ip} on ${this.name}`);
          failures.push({type: "ping", target: ip});
          if (sendEvent)
            era.addStateEvent(EventConstants.EVENT_PING_STATE, this.name+"-"+ip, 1, {
              "wan_test_ip":ip,
              "wan_intf_name":wanName,
              "wan_intf_uuid":wanUUID,
              "ping_test_count":pingTestCount,
              "success_rate":received / pingTestCount,
            });
          return received === 0 ? PING_RESULT_ALL_FAILED : PING_RESULT_FAILED;
        }).catch((err) => {
          this.log.error(`Failed to do ping test to ${ip} on ${this.name}`, err.message);
          failures.push({type: "ping", target: ip});
          return PING_RESULT_ALL_FAILED;
        });
      })).then(results => {
        pingReplied = !results.every(r => r === PING_RESULT_ALL_FAILED);
        if (results.some(r => r === PING_RESULT_SUCCESS)) {
          pingResult = true;
        } else if (results.every(r => r === PING_RESULT_ALL_FAILED)) {
          this.log.error(`Ping test failed to all ping test targets on ${this.name} (0 packets received; dest may be unreachable)`);
          pingResult = false;
          // active = false;
          needFallbackCheck = true;
        } else {
          // at least one ping target give responses
          this.log.error(`Ping test failed to all ping test targets on ${this.name}`);
          pingResult = false;
          active = false;
        }
      });
    }

    if (needFallbackCheck) {
      active = await this._checkWanStatusByConntrack();
      if (active)
        this.log.info(`WAN ${this.name}: fallback check passed (recent real traffic to public IPs), treating as connected`);
      else
        this.log.warn(`WAN ${this.name}: fallback check found no recent real traffic to public IPs`);
    }


    if (active && dnsTestEnabled) {
      const nameservers = await this.getDNSNameservers() || [];
      if (!_.isEmpty(nameservers)) {
        const _dnsResult = await this.getDNSResult(dnsTestDomain, sendEvent);
        if (!_dnsResult) {
          // add all nameservers to failures array
          for (const nameserver of nameservers)
            failures.push({ type: "dns", target: nameserver, domain: dnsTestDomain });
          this.log.error(`DNS test failed on all nameservers on ${this.name}`);
          active = false;
          dnsResult = false;
        } else {
          dnsResult = true;
        }
      } else {
        active = false;
        dnsResult = false;
        failures.push({ type: "dns", target: "no nameserver", domain: dnsTestDomain });
        this.log.error(`No DNS nameserver found on ${this.name}`);
      }
    }

    const result = {
      active: active, 
      forceState: carrierResult === true ? forceState : false, // do not honor forceState if carrier is not detected at all
      // Note! here the carrier result sent back to app is FALSE when interface is not ready to connect (carrier down or operstatus not ready or no ip address)
      carrier: carrierResult,
      ping: pingResult,
      pingReplied: pingReplied,
      dns: dnsResult,
      failures: failures,
      ts: Math.floor(new Date() / 1000),
      wanConnState: this.getWANConnState() || {}
    };

    if(!active) {
      result.recentDownTime = result.ts; // record the recent down time
    }

    const WLANInterfacePlugin = require('./wlan_intf_plugin.js')
    if (this instanceof WLANInterfacePlugin)
      result.essid = await this.getEssid();

    if(this._wanStatus) {
      this._wanStatus = Object.assign(this._wanStatus, result);
    }

    return result;
  }

  /**
   * Fallback: check if there is recent real traffic on this WAN (conntrack UPDATE with reply to our IP).
   * Used when all ping targets had 0 packets (ping dest may be unreachable). Counts lines where original
   * dst is a public (non-private) IP. Returns true if at least one such flow is seen.
   * Uses spawn + kill on first match to avoid waiting the full monitorSec when a match is found early.
   * Optional abortSignal: when aborted, settles with false and kills the conntrack process.
   */
  async _checkWanStatusByConntrackForReplyDst(replyDst, monitorSec = CONNTRACK_MONITOR_SEC_DEFAULT, abortSignal = null) {
    if (!replyDst)
      return false;
    return new Promise((resolve) => {
      const child = spawn('sudo', [
        'conntrack', '-E', '-e', 'UPDATE', '--reply-dst', replyDst
      ], { stdio: ['ignore', 'pipe', 'pipe'] });

      let settled = false;
      let timer = null;
      let abortListener = null;
      const killChild = () => {
        if (typeof child.pid === 'number' && child.pid > 0) {
          const k = spawn('sudo', ['pkill', '-9', '-P', String(child.pid)], { stdio: 'ignore' });
          k.on('error', () => {});
        }
      };
      const finish = (value) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (abortListener && abortSignal) {
          try { abortSignal.removeEventListener('abort', abortListener); } catch (_) {}
        }
        killChild();
        resolve(value);
      };
      abortListener = abortSignal ? () => finish(false) : null;
      if (abortSignal) {
        if (abortSignal.aborted) return finish(false);
        abortSignal.addEventListener('abort', abortListener);
      }
      timer = setTimeout(() => finish(false), monitorSec * 1000);
      let buf = '';
      const checkLine = (line) => {
        if (!line.includes('[ASSURED]') || !/(udp|ESTABLISHED)/.test(line)) return;
        const m = line.match(/dst=([^\s]+)/);
        if (!m || !m[1] || ip.isPrivate(m[1])) return;
        finish(true);
      };
      child.stdout.on('data', (chunk) => {
        buf += chunk.toString();
        const lines = buf.split('\n');
        buf = lines.pop() || '';
        for (const line of lines)
          if (line.trim()) checkLine(line);
      });
      child.stderr.on('data', () => {});
      child.on('error', () => finish(false));
      child.on('close', () => {
        if (buf.trim()) checkLine(buf.trim());
        finish(false);
      });
    });
  }

  async _checkWanStatusByConntrack() {
    const ip4s = await this.getIPv4Addresses();
    if (!ip4s || ip4s.length === 0) return false;
    const state = this._wanConnState || {};
    const { failureCount = 0, successCount = 0 } = state;
    let monitorSec = CONNTRACK_MONITOR_SEC_DEFAULT;
    
    if (failureCount > 0 && failureCount <= ON_OFF_THRESHOLD) {
      monitorSec = CONNTRACK_MONITOR_SEC_AFTER_FAILURE;
    } else if (successCount > 0 && successCount <= OFF_ON_THRESHOLD) {
      monitorSec = CONNTRACK_MONITOR_SEC_AFTER_SUCCESS;
    }
  
    const replyDsts = [...new Set(ip4s.map(a => a.split('/')[0].trim()).filter(Boolean))];
    if (replyDsts.length === 0) return false;

    const controller = createAbortController();
    const { signal } = controller;
    const promises = replyDsts.map((d) => this._checkWanStatusByConntrackForReplyDst(d, monitorSec, signal));

    // node 10 and 12 not support Promise.any
    return new Promise((resolve) => {
      let settled = false;
      let falseCount = 0;
      const len = promises.length;
      const onTrue = () => {
        if (settled) return;
        settled = true;
        controller.abort();
        resolve(true);
      };
      const onFalse = () => {
        falseCount += 1;
        if (falseCount === len && !settled) {
          settled = true;
          resolve(false);
        }
      };
      promises.forEach((p) => p.then((v) => (v ? onTrue() : onFalse())).catch(() => onFalse()));
    });
  }

  setPendingTest(v = false) {
    this._pendingTest = v;
    if (v)
      this._pendingTestTimestamp = Date.now() / 1000;
  }

  isPendingTest() {
    return this._pendingTest || false;
  }

  // use throw error for Promise.any
  async _getDNSResult(dnsTestDomain, srcIP, nameserver, sendEvent = false, af = 4) {
    const args = [`-${af}`, "-b", srcIP, "+time=3", "+short", "+tries=2", `@${nameserver}`, dnsTestDomain];
    this.log.debug("dig dns command:", "dig", args.join(" "));
    const result = await execFile("dig", args).catch((err) => null);

    let dnsResult = null;

    if (result && result.stdout && result.stdout.trim().length !== 0)  {
      let lines = result.stdout.trim().split("\n");
      lines = lines.filter((l) => {
        return ip.isV4Format(l) || ip.isV6Format(l);
      });
      if (lines.length !== 0) {
        dnsResult = lines[0];
      }
    }

    const wanName = this.networkConfig && this.networkConfig.meta && this.networkConfig.meta.name;
    const wanUUID = this.networkConfig && this.networkConfig.meta && this.networkConfig.meta.uuid;

    if (sendEvent)
      era.addStateEvent(EventConstants.EVENT_DNS_STATE, nameserver, dnsResult ? 0 : 1, {
        "wan_intf_name":wanName,
        "wan_intf_uuid":wanUUID,
        "wan_intf_address":srcIP,
        "name_server":nameserver,
        "dns_test_domain":dnsTestDomain
      });

    if(dnsResult) {
      return dnsResult;
    } else {
      throw new Error("no dns result");
    }
  }

  async getDNSResult(dnsTestDomain, sendEvent = false) {
    const nameservers = await this.getDNSNameservers();
    const ip4s = await this.getIPv4Addresses();
    const ip6s = await this.getIPv6Addresses();

    if (_.isArray(nameservers) && nameservers.length !== 0 && _.isArray(ip4s) && ip4s.length !== 0) {
      const srcIP = ip4s[0].split('/')[0];
      const promises = [];
      for(const nameserver of nameservers) {
        if (!new Address4(nameserver).isValid()) continue;
        promises.push(this._getDNSResult(dnsTestDomain, srcIP, nameserver, sendEvent));
      }
      if (!_.isEmpty(promises)) {
        const result = await Promise.any(promises).catch((err) => {
          this.log.warn("no valid ipv4 dns nameservers on", this.name, err.message);
        });
        if (result)
          return result;
      }
    }

    if (_.isArray(nameservers) && nameservers.length !== 0 && _.isArray(ip6s) && ip6s.length !== 0) {
      const srcIPs = ip6s.map(i => i.split('/')[0]);
      const promises = [];
      for(const nameserver of nameservers) {
        for (const srcIP of srcIPs) {
          const ipaddr  = new Address6(srcIP);
          if (!ipaddr.isValid() || ipaddr.isLinkLocal()) continue;
          if (!new Address6(nameserver).isValid()) continue;
          promises.push(this._getDNSResult(dnsTestDomain, srcIP, nameserver, sendEvent, 6));
        }
      }
      if (!_.isEmpty(promises)) {
        const result = await Promise.any(promises).catch((err) => {
          this.log.warn("no valid ipv6 dns nameservers on", this.name, err.message);
        });
        if (result)
          return result;
      }
    }
    this.log.error(`no valid dns from any nameservers on ${this.name}`);
    return null;
  }

  async renewDHCPLease() {
    const ts = Math.floor(Date.now() / 1000);
    const execSuccess = await execFile("sudo", ["systemctl", "restart", `firerouter_dhclient@${this.name}`]).then(() => true).catch((err) => false);
    if (!execSuccess)
      return null;
    while (true) {
      const info = await this.getLastDHCPLeaseInfo();
      if (info && Number(info.ts) >= ts)
        return info;
      await util.delay(1000);
      const curTs = Date.now() / 1000;
      if (curTs - ts > 30)
        return null;
    }
  }

  async getLastDHCPLeaseInfo() {
    const info = await rclient.zrangeAsync(`dhclient_record:${this.name}`, -1, -1).then((data) => data && JSON.parse(data)).catch((err) => null);
    return info;
  }

  async renewDHCP6Lease() {
    const execSuccess = await execFile("sudo", ["systemctl", "restart", `firerouter_dhcpcd6@${this.name}`]).then(() => true).catch((err) => false);
    if (!execSuccess)
      return null;
    await util.delay(5000);
    const info = await this.getLastDHCP6LeaseInfo();
    return info;
  }

  async getLastDHCP6LeaseInfo() {
    const info = {};
    const paths = [`/dev/shm/dhcpcd.ra.${this.name}`, `/dev/shm/dhcpcd.lease6.${this.name}`];
    for (const path of paths) {
      const content = await fs.readFileAsync(path, {encoding: "utf8"}).catch((err) => null);
      if (content) {
        const lines = content.split("\n").filter(line => line.length > 0);
        for (const line of lines) {
          const [ key, value ] = line.split('=', 2);
          switch (key) {
            case "ip6": {
              const ip6 = value && value.split(",").filter(ip => ip.length > 0);
              info.ip6 = ip6;
              break;
            }
            case "gw6": {
              const gw6 = value;
              if (gw6)
                info.gw6 = gw6;
              break;
            }
            case "ra_ts": {
              info.ra_ts = Number(value);
              break;
            }
            case "ra_vltime": {
              if (!isNaN(value))
                info.ra_lifetime = Number(value);
              break;
            }
            case "ia_na_vltimes": {
              const addresses = [];
              info["ia_na"] = {addresses};
              const ianas = value.split(",").filter(iana => iana.length > 0);
              for (const iana of ianas) {
                const [address, lifetime] = iana.split("@", 2);
                addresses.push({address, lifetime: lifetime && Number(lifetime)});
              }
              break;
            }
            case "ia_pd_vltimes": {
              const addresses = [];
              info["ia_pd"] = {addresses};
              const ianas = value.split(",").filter(iana => iana.length > 0);
              for (const iana of ianas) {
                const [address, lifetime] = iana.split("@", 2);
                addresses.push({address, lifetime: lifetime && Number(lifetime)});
              }
              break;
            }
            case "ts": {
              info.ts = Number(value);
              break;
            }
          }
        }
      }
    }
    return info;
  }

  async getSubIntfs() {
    return null;
  }

  async getActiveIntfs() {
    return null;
  }

  async _getRtId() {
    if (!this.isWAN())
      return null;
    if (!this.rtId) {
      this.rtId = await routing.createCustomizedRoutingTable(`${this.name}_default`);
    }
    return this.rtId;
  }

  async state() {
    let [mac, mtu, carrier, duplex, speed, operstate, txBytes, rxBytes, rtid, ip4s, routableSubnets, ip6, gateway, gateway6, dns, origDns, dns6, origDns6, pds, present, subIntfs, activeIntfs] = await Promise.all([
      this._getSysFSClassNetValue("address"),
      this._getSysFSClassNetValue("mtu"),
      this._getSysFSClassNetValue("carrier"),
      this._getSysFSClassNetValue("duplex"),
      this._getSysFSClassNetValue("speed"),
      this._getSysFSClassNetValue("operstate"),
      this._getSysFSClassNetValue("statistics/tx_bytes"),
      this._getSysFSClassNetValue("statistics/rx_bytes"),
      this._getRtId(),
      this.getIPv4Addresses(),
      this.getRoutableSubnets(),
      this.getIPv6Addresses(),
      this.isWAN() ? (routing.getInterfaceGWIP(this.name) || null) : null,
      this.isWAN() ? (routing.getInterfaceGWIP(this.name, 6) || null) : null,
      this.getDns4Nameservers(),
      this.getOrigDNSNameservers(),
      this.getDns6Nameservers(),
      this.getOrigDNS6Nameservers(),
      this.getPrefixDelegations(),
      this.isInterfacePresent(),
      this.getSubIntfs(),
      this.getActiveIntfs()
    ]);
    const ip4 = _.isEmpty(ip4s) ? null : ip4s[0];
    let wanConnState = null;
    let wanTestResult = null;
    if (this.isWAN()) {
      wanConnState = this.getWANConnState() || {};
      wanTestResult = this._wanStatus; // use a different name to differentiate from existing wanConnState
    }
    return {mac, mtu, carrier, duplex, speed, operstate, txBytes, rxBytes, ip4, ip4s, routableSubnets, ip6, gateway, gateway6, dns, origDns, dns6, origDns6, pds, rtid, wanConnState, wanTestResult, present, subIntfs, activeIntfs};
  }

  // counts the events after which a check of this interface, e.g. one that passed seconds ago, no longer holds; a check with
  // failures is one of them. Those of the interfaces it is set up on, e.g. the link of a pppoe, arrive here too and count as well
  propagateEvent(e) {
    const payload = event.getEventPayload(e);
    const eventType = event.getEventType(e);
    if (STATE_CHANGE_EVENTS.has(eventType)
      || eventType === event.EVENT_WAN_CONN_CHECK && !(payload && payload.active && _.isEmpty(payload.failures)))
      this.noteStateChange();
    // a check of a WAN taking a new uplink ends the hold of change notifications once the uplink is joined: a passed one once
    // routing has taken the WAN, which releases it, or a few seconds later if routing has nothing to change; a failed one once
    // the lease is there
    if (eventType === event.EVENT_WAN_CONN_CHECK && payload && payload.intf === this.name && pl.isPublishHoldJoined(this.name)) {
      if (payload.active)
        pl.releasePublishesLater(this.name, 10000, "check passed, routing unchanged", () => {
          const routing = pl.getPluginInstance("routing", "global");
          return Boolean(routing && routing.isDefaultRoutingApplyPending && routing.isDefaultRoutingApplyPending());
        });
      else
        // whether or not another WAN is ready, the WAN has no address yet
        Promise.resolve(this.isAwaitingNewUplinkLease ? this.isAwaitingNewUplinkLease() : false).then((awaiting) => {
          if (!awaiting)
            return pl.releasePublishes(this.name, "check failed");
        }).catch(() => {});
    }
    super.propagateEvent(e);
  }

  // also when a change is known before its event arrives, e.g. a lease whose event is delayed
  noteStateChange() {
    this.stateChangeCount = (this.stateChangeCount || 0) + 1;
  }

  onEvent(e) {
    if (!event.isLoggingSuppressed(e))
      this.log.info(`Received event on ${this.name}`, e);
    const eventType = event.getEventType(e);
    switch (eventType) {
      case event.EVENT_IF_UP: {
        if (this.isWAN()) {
          // although pending test flag will be set after apply() is scheduled later, still need to set it here to prevent inconsistency in intermediate state
          this.setPendingTest(true);
          this._wanConnState = this._wanConnState || { ready: true, successCount: OFF_ON_THRESHOLD - 1, failureCount: 0 };
          this._wanConnState.successCount = OFF_ON_THRESHOLD - 1;
          this._wanConnState.failureCount = ON_OFF_THRESHOLD - 1;
          if (this.hasHardwareAddress()) {
            // WAN interface plugged, need to restart dhcp client if applicable
            if (this.isDHCP()) {
              if (this.networkConfig.dhcp) {
                this.flushIP(4).then(() => this.renewDHCPLease()).catch((err) => {
                  this.log.error(`Failed to renew DHCP lease on interface ${this.name}`, err.message);
                });
              }
              if (this.networkConfig.dhcp6) {
                this.flushIP(6).then(() => this.renewDHCP6Lease()).catch((err) => {
                  this.log.error(`Failed to renew DHCPv6 lease on interface ${this.name}`, err.message);
                });
              }
            }
          } else {
            // for interface that does not have L2, e.g., pppoe, simply reapply config on it
            this.propagateConfigChanged(Plugin.CHANGE_FULL);
            pl.scheduleReapply();
          }
        }
        break;
      }
      case event.EVENT_IF_PRESENT:
      case event.EVENT_IF_DISAPPEAR: {
        if (this.networkConfig && this.networkConfig.allowHotplug === true && platform.isHotplugSupported(this.name)) {
          pl.acquireApplyLock(async () => {
            platform.clearMacCache(this.name);
            this._reapplyNeeded = true;
            // trigger downstream plugins to reapply config
            this.propagateConfigChanged(Plugin.CHANGE_FULL);
            pl.scheduleReapply();
          });
        }
        break;
      }
      case event.EVENT_DNS6_CHANGE: {
        const payload = event.getEventPayload(e);
        if (payload.intf === this.name && this.isWAN()) {
          // update DNS from DHCP
          pl.acquireApplyLock(async () => {
            await this.applyDnsSettings().then(() => this.updateRouteForDNS()).catch((err) => {
              this.log.error(`Failed to apply DNS settings and update DNS route on ${this.name}`, err.message);
            });
            return pl.publishIfaceChangeApplied();
          }).catch((err) => {
            this.log.error(`Failed to apply DNSv6 settings on ${this.name}`, err.message);
          });
        }
        break;
      }
      case event.EVENT_PD_CHANGE:
      case event.EVENT_PPPOE_IPV6_UP: {
        const payload = event.getEventPayload(e);
        const iface = payload.intf;
        if (iface && this.networkConfig.ipv6DelegateFrom === iface) {
          // a redial keeping the prefix publishes no pd_change, so ipv6 up re-applies a LAN left without its address
          this.reapplyIpv6Settings(eventType === event.EVENT_PPPOE_IPV6_UP ? () => this._lacksSubPrefixAddress(iface) : null);
        }
        break;
      }
      case event.EVENT_IP_CHANGE: {
        const payload = event.getEventPayload(e);
        const iface = payload.intf;
        if (iface === this.name && this.isWAN()) {
          this._wanConnState = this._wanConnState || { ready: true, successCount: OFF_ON_THRESHOLD - 1, failureCount: 0 };
          this._wanConnState.successCount = OFF_ON_THRESHOLD - 1;
          this._wanConnState.failureCount = ON_OFF_THRESHOLD - 1;
          // update route for DNS from DHCP
          pl.acquireApplyLock(async () => {
          await this.applyDnsSettings().then(() => this.updateRouteForDNS()).catch((err) => {
            this.log.error(`Failed to apply DNS settings and update DNS route on ${this.name}`, err.message);
          })
          this.onIpChangeApplied();
          this.markOutputConnection().catch((err) => {
            this.log.error(`Failed to add outgoing mark on ${this.name}`, err.message);
          })
          pl.publishIfaceChangeApplied();
          }).catch((err) => {
            this.log.error(`Failed to apply ipchange settings on ${this.name}`, err.message);
          });
        }
        break;
      }
      case event.EVENT_IP6_CHANGE: {
        const payload = event.getEventPayload(e);
        const iface = payload.intf;
        if (iface && this.networkConfig.ipv6PassthroughFrom === iface) {
          this.reapplyIpv6Settings();
        }
        break;
      }
      case event.EVENT_WAN_CONN_CHECK: {
        const payload = event.getEventPayload(e);
        if (!payload)
          return;
        const intf = payload.intf;
        if (intf !== this.name)
          return;
        const wasPendingTest = this.isPendingTest();
        const active = payload.active || false;
        const forceState = payload.forceState;
        const failures = payload.failures;
        this._wanConnState = this._wanConnState || {};
        const currentStatus = this._wanConnState;
        if (active) {
          currentStatus.successCount++;
          currentStatus.failureCount = 0;
        } else {
          if (this.isEthernetBasedInterface()) {
            platform.resetEthernet().catch((err) => {
              this.log.error(`Failed to reset ethernet on ${this.name}`, err.message);
            });
          }
          currentStatus.successCount = 0;
          currentStatus.failureCount++;
          const failureMultipliers = currentStatus.failureCount / DHCP_RESTART_INTERVAL;
          if (currentStatus.failureCount % DHCP_RESTART_INTERVAL == 0 && // exponential-backoff
            (failureMultipliers == 1 || failureMultipliers == 2 || failureMultipliers == 4 || failureMultipliers == 8 || failureMultipliers % 16 == 0)) {
            if (this.networkConfig.dhcp) {
              this.carrierState().then(async (result) => {
                if (result === "1" && await this.needDhcpRestart(payload)) {
                  this.log.info(`Restarting DHCP client on interface ${this.name}, failure count is ${currentStatus.failureCount} ...`);
                  this.renewDHCPLease().catch((err) => {
                    this.log.error(`Failed to renew DHCP lease on interface ${this.name}`, err.message);
                  });
                }
              }).catch((err) => {});
            }
          }
        }
        this.setPendingTest(false);
        let changeDesc = null;
        if (currentStatus.ready && (forceState !== true && currentStatus.failureCount >= ON_OFF_THRESHOLD || forceState === false)) {
          currentStatus.ready = false;
          changeDesc = { intf, ready: false, failures };
        }
        if (!currentStatus.ready && (forceState !== false && (currentStatus.successCount >= OFF_ON_THRESHOLD) || forceState === true)) {
          currentStatus.ready = true;
          changeDesc = { intf, ready: true, failures };
        }
        if (!active) {
          this.onWanCheckFailed().catch((err) => {
            this.log.error(`Failed to handle the failed wan check on ${this.name}`, err.message);
          });
        }
        if (wasPendingTest) {
          const duration = this._pendingTestTimestamp ? (Math.floor(Date.now() / 1000) - this._pendingTestTimestamp) : 0;
          this.log.info(`Finished 1st wan status test (took ${duration} seconds) after config change, ${this.name} final status: `, currentStatus);
        }
        if (!changeDesc && wasPendingTest) {
          changeDesc = { intf, ready: currentStatus.ready, failures }
        }
        if (changeDesc)
          this.publishWANStateChange(changeDesc);
        break;
      }
      default:
    }
  }

  isReady() {
    return this._wanConnState && this._wanConnState.ready || false;
  }

  // called once the DNS settings and routes of a new address of this WAN are in place
  onIpChangeApplied() {
  }

  // called at a backoff step of failed wan checks with the dhcp and carrier conditions met. renew dhcp lease if
  // gateway is unreachable or internet is down globally
  async needDhcpRestart(wanCheck) {
    const reachable = await this.gatewayReachable();
    const routingPlugin = pl.getPluginInstance("routing", "global");
    return !reachable || !!(routingPlugin && _.isEmpty(routingPlugin.getActiveWANPlugins()));
  }

  // called on every failed wan connectivity check of this interface, after its ready state is updated
  async onWanCheckFailed() {
  }

  async publishWANStateChange(changeDesc) {
    this.log.info("publish WAN state change", changeDesc);
    await pclient.publishAsync(Message.MSG_FR_WAN_STATE_CHANGED, JSON.stringify(changeDesc)).catch((err) => {});
  }

  isEthernetBasedInterface() {
    return false;
  }
}

module.exports = InterfaceBasePlugin;
