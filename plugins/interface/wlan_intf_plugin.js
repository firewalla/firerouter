/*    Copyright 2021-2024 Firewalla Inc.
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
const Plugin = require('../plugin.js');

const { exec, execFile } = require('child-process-promise');
const pl = require('../plugin_loader.js');
const ncm = require('../../core/network_config_mgr')
const r = require('../../util/firerouter.js');
const fs = require('fs');
const Promise = require('bluebird');
Promise.promisifyAll(fs);
const event = require('../../core/event.js');
const util = require('../../util/util.js');
const { parseListNetworks } = require('../../util/wpa_cli.js');
const rclientDB0 = require('../../util/redis_manager.js').getPrimaryDBRedisClient()

const platform = require('../../platform/PlatformLoader.js').getPlatform();
const GoldPlatform = require('../../platform/gold/GoldPlatform')
const log = require('../../util/logger.js')(__filename);
const _ = require('lodash');

const wpaSupplicantServiceFileTemplate = `${r.getFireRouterHome()}/scripts/firerouter_wpa_supplicant@.template.service`;
const wpaSupplicantScript = `${r.getFireRouterHome()}/scripts/wpa_supplicant.sh`;
// the routing apply of the config that switched the uplink runs right after it, a later one is about another change
const UPLINK_CHANGE_MAX_AGE = 120000;
// how long after the STA connected a missing lease is taken as on its way rather than as a failed uplink
const LEASE_WAIT_MAX = 30000;

const AP_SCAN_RESTORE_DEBOUNCE_MS = 2000;
const AP_SCAN_RESTORE_WATCHDOG_MS = 35000;

const WPA_SCAN_MIN_INTERVAL_MS = 60 * 1000;
// wpa_supplicant is connected or connecting, a scan would only get in its way
const WPA_STATES_NO_SCAN = new Set(['COMPLETED', 'AUTHENTICATING', 'ASSOCIATING', 'ASSOCIATED', '4WAY_HANDSHAKE', 'GROUP_HANDSHAKE']);

class WLANInterfacePlugin extends InterfaceBasePlugin {

  static async preparePlugin() {
    await platform.overrideWLANKernelModule();
    await platform.reloadWLANKernelModule();
    await platform.installWLANTools();
    await platform.setWifiDynamicDebug();
    await execFile("sudo", ["cp", "-f", `${r.getFireRouterHome()}/scripts/rsyslog.d/14-wpa_supplicant.conf`, "/etc/rsyslog.d/"]);
    await execFile("sudo", ["cp", "-f", `${r.getFireRouterHome()}/scripts/rsyslog.d/13-rtw.conf`, "/etc/rsyslog.d/"]);
    pl.scheduleRestartRsyslog();
    await execFile("sudo", ["cp", "-f", `${r.getFireRouterHome()}/scripts/logrotate.d/wpa_supplicant`, "/etc/logrotate.d/"]);
    await execFile("sudo", ["cp", "-f", `${r.getFireRouterHome()}/scripts/logrotate.d/rtw`, "/etc/logrotate.d/"]);
    // make crontab persistent, this actually depends on Firewalla code, but that's fine cuz
    // update_crontab.sh exists in both Gold and Purple's base image, and covers ~/.firewalla/config/crontab/
    await execFile("mkdir", ["-p", `${r.getFirewallaUserConfigFolder()}/crontab`])
    await exec(`echo "*/10 * * * * sudo logrotate /etc/logrotate.d/rtw" > ${r.getFirewallaUserConfigFolder()}/crontab/rtw-logrotate`)
    await execFile(`${r.getFirewallaHome()}/scripts/update_crontab.sh`, []).catch(()=>{})
    await this.createDirectories();
    await this.installWpaSupplicantScript();
    await this.installSystemService();
  }

  static async createDirectories() {
    await execFile("mkdir", ["-p", `${r.getUserConfigFolder()}/wpa_supplicant`]).catch((err) => {});
    await execFile("mkdir", ["-p", `${r.getRuntimeFolder()}/wpa_supplicant`]).catch((err) => {});
    await execFile("mkdir", ["-p", r.getTempFolder()]).catch((err) => {});
  }

  static async installSystemService() {
    let content = await fs.readFileAsync(wpaSupplicantServiceFileTemplate, {encoding: 'utf8'});
    content = content.replace(/%WPA_SUPPLICANT_DIRECTORY%/g, r.getTempFolder());
    const targetFile = r.getTempFolder() + "/firerouter_wpa_supplicant@.service";
    await fs.writeFileAsync(targetFile, content);
    await execFile("sudo", ["cp", targetFile, "/etc/systemd/system"]);
  }

  static async installWpaSupplicantScript() {
    await execFile("cp", [wpaSupplicantScript, `${r.getTempFolder()}/wpa_supplicant.sh`]);
  }

  static async getInstanceWithWpaSupplicant(iwPhy) {
    const wpas = Object.values(pl.getPluginInstances("interface"))
      .filter(p => p instanceof WLANInterfacePlugin && _.get(p, 'networkConfig.wpaSupplicant'))
    let wpa = null;
    // find the wlan interface with the same iw phy as the input iwPhy
    for (const iface of wpas) {
      const phy = await fs.readFileAsync(`/sys/class/net/${iface.name}/phy80211/name`, {encoding: "utf8"}).catch((err) => null);
      if (phy == iwPhy) {
        wpa = iface;
        break;
      }
    }
    if (!wpa || await wpa.isInterfacePresent() == false) {
      console.error(`No wlan interface configured with wpa_supplicant`);
      return null
    }
    return wpa
  }

  // args is the wpa_cli command as argv, one element per argument. it is not a command line: a
  // value is passed through as it stands, so an SSID or a passphrase holding a space stays one
  // argument rather than being split on whitespace the way a shell would
  static async simpleWpaCommand(iwPhy, args) {
    if (!_.isArray(args) || !args.length || !args.every(a => _.isString(a) && a.length))
      throw new Error('Empty command')

    const instance = await WLANInterfacePlugin.getInstanceWithWpaSupplicant(iwPhy)
    if (instance) {
      const ctlSocket = `${r.getRuntimeFolder()}/wpa_supplicant/${instance.name}`
      return WLANInterfacePlugin.execWpaCli(instance.name, ctlSocket, args)
    }
  }

  // ctrlDir is the control socket directory of the interface's wpa_supplicant or hostapd
  static async execWpaCli(ifname, ctrlDir, args) {
    return execFile("sudo", [await platform.getWpaCliBinPath(), "-p", ctrlDir, "-i", ifname].concat(args));
  }


  static async _setInterfaceLinkState(iface, up) {
    const isWifiClient = iface === platform.getWifiClientInterface();
    const wpaService = `firerouter_wpa_supplicant@${iface}`;

    if (!up && isWifiClient) {
      await execFile("sudo", ["systemctl", "stop", wpaService]).catch((err) => {
        log.error(`Failed to stop ${wpaService}`, err.message);
      });
    }

    await execFile("sudo", ["ip", "link", "set", iface, up ? 'up' : 'down']).catch((err) => {
      // interface link may not exist, ignore error here
    });

    if (up && isWifiClient) {
      await execFile("sudo", ["systemctl", "start", wpaService]).catch((err) => {
        log.error(`Failed to start ${wpaService}`, err.message);
      });
    }
  }

  static _runExclusiveWLANOp(op) {
    const result = this._apScanExclusiveOp.then(op);
    this._apScanExclusiveOp = result.catch((err) => {
      log.error('Exclusive WLAN operation failed', err.message);
    });
    return result;
  }

  static _cancelAPScanRestoreTimer() {
    if (this._apScanRestoreTimer) {
      clearTimeout(this._apScanRestoreTimer);
      this._apScanRestoreTimer = null;
    }
  }

  // Acquire exclusive WLAN for AP scan. Returns true if acquired (caller must release).
  static async prepareAPScanInterface(apScanInterface) {
    const sibling = platform.getExclusiveWLANSibling(apScanInterface);
    if (!sibling) {
      return false;
    }

    await this._runExclusiveWLANOp(async () => {
      this._cancelAPScanRestoreTimer();
      // _setInterfaceLinkState is an idempotent operation; consider executing it every time to avoid unexpected issues.
      log.info(`AP scan: ${sibling} down, then ${apScanInterface} up`);
      await this._setInterfaceLinkState(sibling, false);
      await this._setInterfaceLinkState(apScanInterface, true);
      this._apScanRefCount++;
      this._apScanRestoreArgs = { apScanInterface, sibling };
      // Watchdog only: restore if release never arrives (e.g. hung wpa_cli).
      this._scheduleAPScanInterfaceRestore(apScanInterface, sibling, AP_SCAN_RESTORE_WATCHDOG_MS);
    });
    return true;
  }

  // Release after scan completes (success or failure). Debounces restore for back-to-back scans.
  static releaseAPScanInterface() {
    if (!this._apScanRestoreArgs) {
      return;
    }
    const { apScanInterface, sibling } = this._apScanRestoreArgs;
    if (this._apScanRefCount > 0) {
      this._apScanRefCount--;
    }
    if (this._apScanRefCount === 0) {
      this._scheduleAPScanInterfaceRestore(apScanInterface, sibling, AP_SCAN_RESTORE_DEBOUNCE_MS);
    }
  }

  static _scheduleAPScanInterfaceRestore(apScanInterface, sibling, delayMs) {
    this._cancelAPScanRestoreTimer();
    this._apScanRestoreTimer = setTimeout(() => {
      this._apScanRestoreTimer = null;
      this._runExclusiveWLANOp(async () => {
        // Clear state even on watchdog path (refcount may have leaked).
        this._apScanRefCount = 0;
        this._apScanRestoreArgs = null;
        await this._restoreExclusiveWLANForAPScan(apScanInterface, sibling);
      });
    }, delayMs);
  }

  static async _restoreExclusiveWLANForAPScan(apScanInterface, sibling) {
    const siblingPlugin = pl.getPluginInstance('interface', sibling);
    const siblingShouldUp = siblingPlugin && platform.shouldBringWLANInterfaceUp(siblingPlugin);
    log.info(`AP scan restore: ${sibling} ${siblingShouldUp ? 'up' : 'down'}, ${apScanInterface} ${!siblingShouldUp ? 'up' : 'down'}`);
    if (siblingShouldUp) {
      await this._setInterfaceLinkState(apScanInterface, false);
      await this._setInterfaceLinkState(sibling, true);
    } else {
      await this._setInterfaceLinkState(sibling, false);
      await this._setInterfaceLinkState(apScanInterface, true);
    }
  }

  getDefaultMTU() {
    return 1500;
  }

  getBaseIntf() {
    return this.networkConfig.baseIntf || platform.getDefaultBaseIntf(this.name);
  }

  getWlanType() {
    return this.networkConfig.type || platform.getDefaultWLanType(this.name);
  }

  async _downExclusiveWLANSibling() {
    const sibling = platform.getExclusiveWLANSibling(this.name);
    if (!sibling) {
      return;
    }
    await execFile("sudo", ["ip", "link", "set", sibling, "down"]).catch((err) => {
      // interface link may not exist, ignore error here
    });
    return;
  }

  async interfaceUpDown() {
    if (platform.shouldBringWLANInterfaceUp(this)) {
      await this._downExclusiveWLANSibling();
      await execFile("sudo", ["ip", "link", "set", this.name, "up"]).catch((err) => {
        this.log.error(`Failed to turn on interface ${this.name}`, err.message);
      });
    } else {
      await execFile("sudo", ["ip", "link", "set", this.name, "down"]).catch((err) => {
        this.log.error(`Failed to turn off interface ${this.name}`, err.message);
      });
    }
  }

  async readyToConnect() {
    const carrier = await this.carrierState();
    if (carrier !== "1") {
      return false;
    }

    const operstate = await this.operstateState();
    if (operstate !== "up") {
      return false;
    }

    const ipv4Addrs = await this.getIPv4Addresses();
    const ipv6Addrs = await this.getRoutableIPv6Addresses();

    if (_.isEmpty(ipv4Addrs) && _.isEmpty(ipv6Addrs)) {
      return false;
    }

    return true;
  }

  async apply() {
    // a config that adds, changes or removes networks of a Wi-Fi WAN: what firewalla reloads for it waits until the WAN is up on
    // the uplink it joins, held before wpa_supplicant starts or takes the new networks and before this reapply publishes
    if (this.isWAN() && this._uplinkChangeTs && Date.now() - this._uplinkChangeTs < UPLINK_CHANGE_MAX_AGE)
      pl.holdPublishes(this.name, "networks changed");
    if (this._liveNetworks) {
      const prevNetworks = this._liveNetworks;
      delete this._liveNetworks;
      if (await this._updateNetworksLive(prevNetworks)) {
        // no routing apply follows to take it, a later one would take the network added here for an uplink switched to
        delete this._uplinkChangeTs;
        return;
      }
      // rebuilt in this reapply as for any other change of its own: the switch the app sends once the config is saved needs
      // wpa_supplicant running on the new list
      await this.flush();
    }
    if (platform.wifiSD && await this.isInterfacePresent() && !await r.verifyPermanentMAC(this.name)) {
      this.log.error(`Permanent MAC address of ${this.name} is not valid, ignore it`);
      return;
    }
    await super.apply();
  }

  // the current list of networks, if the list is all newConfig changes on this Wi-Fi WAN: networks added, removed, edited or
  // reordered. wpa_supplicant takes the new list as it runs, so the address of the WAN and everything set up on top of it stay,
  // e.g. while the app adds an SSID to switch to
  _networksOnlyChange(newConfig) {
    if (!this.networkConfig || !newConfig || !this.isWAN() || this.networkConfig.enabled !== true)
      return null;
    if (!_.isEqual(_.omit(this.networkConfig, ["wpaSupplicant"]), _.omit(newConfig, ["wpaSupplicant"])))
      return null;
    const prev = this.networkConfig.wpaSupplicant;
    const next = newConfig.wpaSupplicant;
    if (!_.isObject(prev) || !_.isObject(next) || !_.isEqual(_.omit(prev, ["networks"]), _.omit(next, ["networks"])))
      return null;
    const prevNetworks = prev.networks || [];
    const networks = next.networks || [];
    if (!Array.isArray(prevNetworks) || !Array.isArray(networks) || _.isEqual(prevNetworks, networks))
      return null;
    return prevNetworks;
  }

  getConfigChangeType(newConfig) {
    if (this._networksOnlyChange(newConfig))
      return Plugin.CHANGE_SELF;
    return super.getConfigChangeType(newConfig);
  }

  // a change of its own only while no other one is pending, e.g. a full one from an event
  onConfigChanged(changeType) {
    const pendingOther = this._reapplyNeeded === true && !this._selfOnlyChange;
    super.onConfigChanged(changeType);
    this._selfOnlyChange = changeType === Plugin.CHANGE_SELF && !pendingOther;
  }

  isFlushNeeded(newConfig) {
    this._liveNetworks = (this._selfOnlyChange && this._networksOnlyChange(newConfig)) || null;
    return !this._liveNetworks && super.isFlushNeeded(newConfig);
  }

  // puts the current list of networks into the running wpa_supplicant, the config file is rewritten first. Networks appended
  // while it runs just the previous list are added to it, so the uplink it is connected to stays. Any other change has it read
  // the file again (reconfigure): it then leaves the uplink and joins by the new list. Either way it lists the networks in the
  // order of the file, under new ids on every read. False on any failure, the interface is then rebuilt
  async _updateNetworksLive(prevNetworks) {
    const ctrlDir = `${r.getRuntimeFolder()}/wpa_supplicant/${this.name}`;
    const cli = async (...args) => (await WLANInterfacePlugin.execWpaCli(this.name, ctrlDir, args)).stdout.trim();
    const cliOK = async (...args) => util.expectWpaCliOK(await WLANInterfacePlugin.execWpaCli(this.name, ctrlDir, args), args);
    const networks = this.networkConfig.wpaSupplicant.networks || [];
    const changedNetworks = this._changedNetworks || [];
    this._changedNetworks = [];
    try {
      const status = await this.getWpaStatus();
      if (!status.wpa_state)
        throw new Error("wpa_supplicant is not running");
      const ids = parseListNetworks(await cli("list_networks")).map(n => n.id);
      // a network a switch added at runtime is not in the list
      const appendOnly = networks.length > prevNetworks.length && _.isEqual(networks.slice(0, prevNetworks.length), prevNetworks)
        && ids.length === prevNetworks.length;
      await this.writeConfigFile();
      if (appendOnly) {
        // not connected, it joins a new network as soon as it has it, which the platform prepares as for a start
        if (status.wpa_state !== "COMPLETED")
          await this._prepareLiveStart(changedNetworks);
        const blocks = await this._readNetworkBlocks();
        for (let i = prevNetworks.length; i < networks.length; i++) {
          const id = await cli("add_network");
          if (!/^\d+$/.test(id))
            throw new Error(`add_network gave ${id} for network ${i}`);
          for (const [key, value] of blocks[i] || [])
            await cliOK("set_network", id, key, value).catch((err) => {
              throw new Error(util.wpaCliFailureMessage(err, `set ${key} of network ${id} on ${this.name}`));
            });
          await cliOK("enable_network", id);
        }
        this.log.info(`Added ${networks.length - prevNetworks.length} network(s) to the running wpa_supplicant on ${this.name}, wpa_state ${status.wpa_state}`);
      } else {
        // it joins by the new list right away, as at a start
        await this._prepareLiveStart(changedNetworks);
        await cliOK("reconfigure");
        this.log.info(`Had the running wpa_supplicant on ${this.name} read its ${networks.length} network(s) again, wpa_state was ${status.wpa_state}, network ids were ${ids}`);
      }
      return true;
    } catch (err) {
      this.log.error(`Failed to update the networks of the running wpa_supplicant on ${this.name}, falling back to a full reapply`, err.message);
      this._changedNetworks = changedNetworks;
      // what is set up on top of it is rebuilt by the next reapply: marked during this one, the loader would apply it later in
      // this one without its flush
      pl.acquireApplyLock(async () => {
        for (const instance of this.changeSubscribers)
          instance.propagateConfigChanged(Plugin.CHANGE_FULL);
        pl.scheduleReapply();
      });
      return false;
    }
  }

  async _prepareLiveStart(changedNetworks) {
    await platform.prepareWpaSupplicantStart(this.name, changedNetworks).catch((err) => {
      this.log.error(`Failed to prepare wpa_supplicant for the new networks on ${this.name}`, err.message);
    });
  }

  // [key, value] pairs of each network block in the config file, in its order
  async _readNetworkBlocks() {
    const content = await fs.readFileAsync(this._getWpaSupplicantConfigPath(), {encoding: "utf8"});
    const blocks = [];
    let block = null;
    for (const line of content.split("\n")) {
      if (line === "network={") {
        block = [];
        blocks.push(block);
      } else if (block && line.trim() === "}") {
        block = null;
      } else if (block) {
        const idx = line.indexOf("=");
        if (idx > 0)
          block.push([line.substring(0, idx).trim(), line.substring(idx + 1)]);
      }
    }
    return blocks;
  }

  async flush() {
    const baseIntf = this.getBaseIntf();
    await super.flush();

    await platform.removeWLANInterface(this);

    if (this.networkConfig && this.networkConfig.wpaSupplicant) {
      await execFile("sudo", ["systemctl", "stop", `firerouter_wpa_supplicant@${this.name}`]).catch((err) => {});
      await fs.unlinkAsync(this._getWpaSupplicantConfigPath()).catch((err) => {});
    }

    if (baseIntf) {
      const baseExists = await execFile("ip", ["link", "show", "dev", baseIntf]).then(() => true).catch(() => false);
      if (baseExists) {
        await execFile("sudo", ["ip", "link", "set", baseIntf, "up"]).catch((err) => {
          this.log.warn(`Failed to restore base interface ${baseIntf} link up`, err.message);
        });
      }
    }
  }

  async configure(networkConfig) {
    // the networks this config adds or changes, e.g. the uplink the app is switching to; none on the first config since
    // firerouter started, while a config without networks yet counts as an empty list
    if (networkConfig !== this.networkConfig) {
      // a malformed list fails later where the wpa_supplicant config is written, not in here where nothing awaits it
      const list = (config) => { const networks = _.get(config, ["wpaSupplicant", "networks"]); return Array.isArray(networks) ? networks : []; };
      const prevNetworks = list(this.networkConfig);
      const networks = list(networkConfig);
      this._changedNetworks = this.networkConfig ? networks.filter(network => !prevNetworks.some(prev => _.isEqual(prev, network))) : [];
      // a removed network can be the one the STA was on, wpa_supplicant then joins another one
      const removed = this.networkConfig ? prevNetworks.filter(prev => !networks.some(network => _.isEqual(prev, network))) : [];
      if (!_.isEmpty(this._changedNetworks) || !_.isEmpty(removed))
        this._uplinkChangeTs = Date.now();
    }
    await super.configure(networkConfig);
  }

  // whether a config since the last call switched this WAN to another uplink, for the routing apply of the same config
  takeUplinkChange() {
    const changed = Boolean(this._uplinkChangeTs) && Date.now() - this._uplinkChangeTs < UPLINK_CHANGE_MAX_AGE;
    delete this._uplinkChangeTs;
    return changed;
  }

  // ready as a new WAN is until its first check, which the apply of the config already made pending
  markReadyUntilChecked() {
    this._wanConnState = this._wanConnState || {};
    this._wanConnState.ready = true;
  }

  // the STA connected and the lease of its uplink has not arrived yet: a WAN check now would fail on the missing address and
  // take a new uplink for a failed one. Up to LEASE_WAIT_MAX, then a missing address counts as before. Only while no other WAN
  // is ready, with one the check goes on so that traffic fails over to it
  // the last lease is often from another uplink, whose address the new one does not answer for: dhclient would request it
  // for several seconds (INIT-REBOOT) before it asks for a lease. An uplink that knows the WAN offers the same address anyway
  _getDHClientExtraStatements() {
    return this.isWAN() ? ["reboot 0;"] : [];
  }

  async isAwaitingLease() {
    if (this._readyWANs().some(wan => wan.name !== this.name))
      return false;
    return this.isAwaitingNewUplinkLease();
  }

  // the STA connected and the lease of its uplink has not arrived yet, whether or not another WAN is ready: a check of this WAN
  // itself, e.g. the one the app asks for after a switch, waits for it in any case
  async isAwaitingNewUplinkLease() {
    if (!this.isWAN() || !this._awaitingLeaseSince || Date.now() - this._awaitingLeaseSince > LEASE_WAIT_MAX)
      return false;
    // the address of the old uplink may still be there until the flush below the connection, the wait ends on a new lease
    return await this.carrierState().catch(() => null) === "1";
  }

  // a new IPv4 lease, noted as dhclient reports it: its ip change event is delivered after a delay, one of the old uplink could
  // arrive after the switch. While a lease is awaited after a join, only one of the client restarted for it counts: the old
  // client may announce one before it is stopped. receivedTs: when it was announced. False for a lease that does not count
  onLeaseChanged(receivedTs = Date.now()) {
    if (this._awaitingLeaseSince && !((this._dhclientRestartTs || 0) >= this._awaitingLeaseSince && receivedTs >= this._dhclientRestartTs))
      return false;
    this._leaseTs = Date.now();
    return true;
  }

  // the DNS settings and routes of the lease are in place once its delayed ip change event is applied, a check before would fail
  // on them. The event of a lease from before the connection does not end the wait
  onIpChangeApplied() {
    if (this._awaitingLeaseSince && !((this._leaseTs || 0) >= this._awaitingLeaseSince))
      return;
    this.ipChangeTs = Date.now();
    delete this._awaitingLeaseSince;
  }

  // reads isReady() of each WAN, not the active list: single routing mode keeps a failed WAN active
  _readyWANs() {
    const routingPlugin = pl.getPluginInstance("routing", "global");
    return ((routingPlugin && routingPlugin.getAllWANPlugins()) || []).filter(wan => wan.isReady());
  }

  _getWpaSupplicantConfigPath() {
    return `${r.getUserConfigFolder()}/wpa_supplicant/${this.name}.conf`;
  }

  async writeConfigFile() {
    const entries = []
    entries.push(`ctrl_interface=DIR=${r.getRuntimeFolder()}/wpa_supplicant/${this.name}`);
    // Seconds to consider old scan results valid for association
    entries.push(...platform.getWpaSupplicantDefaultConfig());

    const wpaSupplicant = JSON.parse(JSON.stringify(this.networkConfig.wpaSupplicant || {}))
    const networks = wpaSupplicant.networks || [];
    delete wpaSupplicant.networks

    const globalConfig = Object.assign({}, platform.getWpaSupplicantGlobalDefaultConfig())
    const iwPhy = await fs.readFileAsync(`/sys/class/net/${this.name}/phy80211/name`, {encoding: "utf8"}).catch((err) => null);
    if (iwPhy) {
       // use exponential scan only if WWLAN is configured
      const frcfg = await ncm.getActiveConfig()
      if (_.isObject(frcfg.hostapd) && Object.keys(frcfg.hostapd).length) {
        for (const iface of Object.keys(frcfg.hostapd)) {
          const phy = await fs.readFileAsync(`/sys/class/net/${iface}/phy80211/name`, {encoding: "utf8"}).catch((err) => null);
          if (phy == iwPhy) {
            Object.assign(globalConfig, {  autoscan: 'exponential:2:300' });
            break;
          }
        }
      }
    }
    // override globalConfig with dynamically-defined configuration
    Object.assign(globalConfig, wpaSupplicant);
    for (const key in globalConfig) {
      const value = await util.generateWpaSupplicantConfig(key, globalConfig);
      entries.push(`${key}=${value}`);
    }

    for (const network of networks) {
      entries.push("network={");
      const networkConfig = Object.assign({}, platform.getWpaSupplicantNetworkDefaultConfig(), network)
      for (const key in networkConfig) {
        const value = await util.generateWpaSupplicantConfig(key, networkConfig);
        entries.push(`\t${key}=${value}`);
      }
      entries.push("}\n");
    }

    await fs.writeFileAsync(this._getWpaSupplicantConfigPath(), entries.join('\n'));
  }

  async createInterface() {
    try {
      const created = await platform.createWLANInterface(this);
      if (created === false) {
        return false;
      }
    } catch (err) {
      this.log.error(`Failed to create wlan interface ${this.name}`, err.message);
      return false;
    }

    // refresh interface state in case something is not relinquished in driver
    await execFile("sudo", ["ip", "link", "set", this.name, "down"]).catch((err) => {});
    const shouldUp = platform.shouldBringWLANInterfaceUp(this);
    if (shouldUp) {
      await this._downExclusiveWLANSibling();
      await execFile("sudo", ["ip", "link", "set", this.name, "up"]).catch((err) => {});
    }

    if (platform instanceof GoldPlatform && await platform.getWlanVendor() == '8821cu') {
      await exec('echo 4 > /proc/net/rtl8821cu/log_level').catch(()=>{})
    }

    if (this.networkConfig.wds && platform.isWDSSupported()) {
      await execFile("sudo", ["iw", "dev", this.name, "set", "4addr", "on"]).catch((err) => {});
    } else {
      await execFile("sudo", ["iw", "dev", this.name, "set", "4addr", "off"]).catch((err) => {});
    }

    if (this.networkConfig.wpaSupplicant) {

      await this.writeConfigFile()

      if (shouldUp) {
        const changedNetworks = this._changedNetworks || [];
        this._changedNetworks = [];
        await platform.prepareWpaSupplicantStart(this.name, changedNetworks).catch((err) => {
          this.log.error(`Failed to prepare wpa_supplicant start on ${this.name}`, err.message);
        });
        await execFile("sudo", ["systemctl", "start", `firerouter_wpa_supplicant@${this.name}`]).catch((err) => {
          this.log.error(`Failed to start firerouter_wpa_supplicant on $${this.name}`, err.message);
        });
      } else {
        await execFile("sudo", ["systemctl", "stop", `firerouter_wpa_supplicant@${this.name}`]).catch((err) => {});
      }
    }

    return true;
  }

  async getEssid() {
    const wpaStatus = await this.getWpaStatus();
    return wpaStatus.ssid;
  }

  async getWpaStatus() {
    // wpa_cli is interoperable on both station and ap interface
    const ctrlDir = this.isWAN() ? `${r.getRuntimeFolder()}/wpa_supplicant/${this.name}` : `${r.getRuntimeFolder()}/hostapd`;
    const lines = await WLANInterfacePlugin.execWpaCli(this.name, ctrlDir, ["status"])
      .then(result => result.stdout.trim().split('\n')).catch(() => []);
    const status = {};
    /*
      for station interface:
      bssid=20:6d:31:61:01:98
      freq=2437
      ssid=TEST
      id=0
      mode=station
      wifi_generation=4
      pairwise_cipher=CCMP
      group_cipher=CCMP
      key_mgmt=WPA2-PSK
      wpa_state=COMPLETED
      ip_address=192.168.242.60
      address=20:6d:31:fa:2a:90
      uuid=23c32869-798e-53d8-bfc2-7d611cfc0e47
      ieee80211ac=1

      for ap interface:
      state=ENABLED
      phy=phy0
      freq=5180
      num_sta_non_erp=0
      num_sta_no_short_slot_time=0
      num_sta_no_short_preamble=0
      olbc=0
      num_sta_ht_no_gf=0
      num_sta_no_ht=0
      num_sta_ht_20_mhz=0
      num_sta_ht40_intolerant=0
      olbc_ht=1
      ht_op_mode=0x11
      hw_mode=a
      country_code=US
      country3=0x20
      cac_time_seconds=60
      cac_time_left_seconds=N/A
      channel=36
      edmg_enable=0
      edmg_channel=0
      secondary_channel=1
      ieee80211n=1
      ieee80211ac=1
      ieee80211ax=1
      ieee80211be=1
      beacon_int=100
      dtim_period=2
      eht_oper_chwidth=2
      eht_oper_centr_freq_seg0_idx=50
      he_oper_chwidth=2
      he_oper_centr_freq_seg0_idx=50
      he_oper_centr_freq_seg1_idx=0
      vht_oper_chwidth=2
      vht_oper_centr_freq_seg0_idx=50
      vht_oper_centr_freq_seg1_idx=0
      vht_caps_info=338979f6
      rx_vht_mcs_map=fffa
      tx_vht_mcs_map=fffa
      ht_caps_info=09ef
      ht_mcs_bitmask=ffff0000000000000000
      supported_rates=0c 12 18 24 30 48 60 6c
      max_txpower=23
      bss[0]=wlan5g_6f5b51
      bssid[0]=20:6d:31:80:00:22
      ssid[0]=o6-5g
      num_sta[0]=0
      bss[1]=wlan5g_c5144d
      bssid[1]=26:6d:31:80:00:22
      ssid[1]=o6-5g-2
      num_sta[1]=0
    */
    let bssIndex = 0;
    for (const line of lines) {
      const sepIndex = line.indexOf('=');
      if (sepIndex === -1) continue;
      const key = line.substring(0, sepIndex);
      const value = line.substring(sepIndex + 1);
      switch (key) {
        case "freq":
          status.freq = Number(value);
          break;
        case "ssid":
          status.ssid = util.parseEscapedString(value);
          break;
        default:
          status[key] = value;
      }
      if (key.startsWith('bss[')) {
        bssIndex = Number(key.substring(4, key.indexOf(']')));
      }
    }
    if (!this.isWAN())
      status.ssid = util.parseEscapedString(status[`ssid[${bssIndex}]`]);
    return status;
  }

  async state() {
    const state = await super.state();
    const vendor = await platform.getWlanVendor().catch( err => {this.log.error("Failed to get WLAN vendor:",err.message); return '';} );
    const wpaStatus = await this.getWpaStatus();
    const essid = wpaStatus.ssid;
    state.essid = essid;
    state.carrier = (this.isWAN()
      ? await this.readyToConnect().catch(() => false)
      : state.essid && state.carrier
    ) ? 1 : 0
    if (state.carrier && state.essid) {
      state.freq = wpaStatus.freq
      state.channel = util.freqToChannel(state.freq)
    }
    state.vendor = vendor;
    return state;
  }

  // a lease problem shows as zero ping replies, not as a failing DNS or HTTP test, and a restart is no help while
  // another WAN is ready. without a ping result the address tells: a lost lease clears it. a gateway that still answers
  // ARP means the uplink is up and only its internet is down, a new lease would not change that
  async needDhcpRestart(wanCheck) {
    if (!this._noWanReady())
      return false;
    if (_.isBoolean(wanCheck.pingReplied)) {
      if (wanCheck.pingReplied)
        return false;
    } else if (!_.isEmpty(await this.getIPv4Addresses())) {
      return false;
    }
    return !await this.gatewayReachable();
  }

  _noWanReady() {
    return !this.isReady() && _.isEmpty(this._readyWANs());
  }

  // wpa_supplicant gives up scanning after a while when its network is gone, so a lost uplink never comes back
  // on its own. scan for it again while the box has no internet
  async onWanCheckFailed() {
    // no wpaSupplicant config means no wpa_supplicant service is running for this interface, there is nothing to scan
    if (!this.networkConfig || !this.networkConfig.wpaSupplicant)
      return;
    if (!this._noWanReady())
      return;
    // a timestamp rather than the failure count, ifdown events trigger extra checks
    const now = Date.now();
    if (now - (this._lastWpaScanTs || 0) < WPA_SCAN_MIN_INTERVAL_MS)
      return;
    this._lastWpaScanTs = now;

    const { wpa_state: wpaState } = await this.getWpaStatus();
    if (WPA_STATES_NO_SCAN.has(wpaState)) {
      this.log.info(`No scan on ${this.name}, wpa_state is ${wpaState}`);
      return;
    }
    // own control socket, not simpleWpaCommand(): it picks the instance by phy, which may be another interface
    const result = await WLANInterfacePlugin.execWpaCli(this.name, `${r.getRuntimeFolder()}/wpa_supplicant/${this.name}`, ["scan"]);
    this.log.info(`Scanning for the network on ${this.name} while no WAN is ready, wpa_state is ${wpaState}:`, result.stdout.trim());
  }

  onEvent(e) {
    super.onEvent(e);
    const eventType = event.getEventType(e);
    // the address is flushed below, a lease is on its way
    if (eventType === event.EVENT_WPA_CONNECTED && this.isWAN() && this.networkConfig.dhcp)
      this._awaitingLeaseSince = Date.now();
    if (eventType === event.EVENT_WPA_CONNECTED) {
      this.wpaConnectedTs = Date.now();
      if (this.isWAN())
        pl.holdPublishes(this.name, "uplink joined", true);
      // need to re-check connectivity status after wifi is switched
      this.setPendingTest(true);
      if (this.isDHCP()) {
        this.flushIP().then(async () => {
          await this.applyIpSettings();
          await this.applyDnsSettings();
          await this.changeRoutingTables();
          if (this.isWAN()) {
            this._wanStatus = {};
            await this.updateRouteForDNS();
            await this.markOutputConnection();
          }
          await pl.publishIfaceChangeApplied();
        }).catch((err) => {
          this.log.error(`Failed to apply IP settings on ${this.name}`, err.message);
        });
      }
    }
  }

  async setHardwareAddress() {
    await super.setHardwareAddress()

    if (platform.wifiSD) try {
      const mac = await this._getSysFSClassNetValue("address")
      await rclientDB0.saddAsync('sys:wifiSD:addresses', mac)
    } catch(err) {
      this.log.error('Failed to log wifiSD mac', err)
    }
  }
}

WLANInterfacePlugin._apScanRestoreTimer = null;
WLANInterfacePlugin._apScanExclusiveOp = Promise.resolve();
WLANInterfacePlugin._apScanRefCount = 0;
WLANInterfacePlugin._apScanRestoreArgs = null;

module.exports = WLANInterfacePlugin;
