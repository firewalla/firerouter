/*    Copyright 2021 Firewalla Inc.
 *
 *    This program is free software: you can redistribute it and/or  modify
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

const fsp = require('fs').promises;
const fs = require('fs');
const crypto = require('crypto');
const Platform = require('../Platform.js');
const _ = require('lodash');
const r = require('../../util/firerouter.js');
const firestatusBaseURL = "http://127.0.0.1:9966";
const { exec, execFile } = require('child-process-promise');
const log = require('../../util/logger.js')(__filename);
const util = require('../../util/util.js');
const { parseListNetworks, isGetNetworkSsid } = require('../../util/wpa_cli.js');
const sensorLoader = require('../../sensors/sensor_loader.js');
const constants = require('../../util/constants.js');
const rclient = require('../../util/redis_manager.js').getRedisClient();
const AsyncLock = require('async-lock');
const lock = new AsyncLock();
const LOCK_INTF_INDEX = "LOCK_INTF_INDEX";
const LOCK_UPLINK_PIN = "LOCK_UPLINK_PIN";
const ETH0_BASE = 0xffff4;
const ETH1_BASE = 0xffffa;
const LOCK_ETHERNET_RESET = "LOCK_ETHERNET_RESET";
const WLAN0_BASE = 0x4;
const FIRMWARE_PATCH_RELOAD = `${r.getRuntimeFolder()}/firmware_patch_reload`;
const FIRMWARE_PATCH_COPY = `/dev/shm/firmware_patch_copy`;
const FIRMWARE_PATCH_SAFE = `${r.getRuntimeFolder()}/firmware_patch_safe`;


LOCK_AP_STATE_AUTOMATA = "LOCK_AP_STATE_AUTOMATA";
const EVENT_WPA_AUTHENTICATING = "EVENT_WPA_AUTHENTICATING";
const EVENT_WPA_DISCONNECTED = "EVENT_WPA_DISCONNECTED";
const EVENT_WPA_CONNECTED = "EVENT_WPA_CONNECTED";
const EVENT_AP_SILENCE_TIMEOUT = "EVENT_AP_SILENCE_TIMEOUT";

const STATE_AP_SILENCE = "STATE_AP_SILENCE";
const STATE_NORMAL = "STATE_NORMAL";

const BAND_24G = "2.4g";
const BAND_5G = "5g";

const LOG_TAG_STA_AP = "[STA_AP]";
// an SSID whose attempt held off the AP is not held off for again until this long after, doubling with each attempt up to
// the max, which is short while no other WAN is ready: the box is offline then, and a stuck uplink costs more than the AP
const ATTEMPT_BACKOFF_BASE = 120000;
const ATTEMPT_BACKOFF_MAX_OFFLINE = 120000;
const ATTEMPT_BACKOFF_MAX = 1800000;
// moving the AP back after a reverted switch is tried again this often while it is rejected
const RESTORE_RETRY_INTERVAL = 10000;
const RESTORE_RETRY_COUNT = 3;
// when an AP moved for an uplink attempt is moved back: after the STA connected, once a switch kept its new uplink, or once
// a switch that did not keep it restored the previous setup
const RESTORE_CONNECTED = "connected";
const RESTORE_KEPT = "kept";
const RESTORE_REVERTED = "reverted";
const WPA_JOINING_STATES = ["AUTHENTICATING", "ASSOCIATING", "ASSOCIATED", "4WAY_HANDSHAKE", "GROUP_HANDSHAKE"];

let errCounter = 0;
const maxErrCounter = 100; // do not try to set mac address again if too many errors.

const hostapdRestartTasks = {};

// the first join of a new uplink is held to its 5G BSS this long, then any of its BSSes may be joined
const UPLINK_PIN_TIMEOUT = 15000;
// ht_capab flags that depend on the width rather than the hardware
const HT_WIDTH_FLAGS_RE = /\[(HT40[+-]|SHORT-GI-40)\]/g;
// a 5G BSS is held to only if a scan saw it this recently
const UPLINK_PIN_SCAN_MAX_AGE = 120000;
// the 5G AP is stopped and a switch held for a DFS uplink BSS a scan saw this recently, the age the app's wlan list is served at
// while the STA is connected
const DFS_HOLD_SCAN_MAX_AGE = 300000;

// hostapd keys that set the AP's channel and width
const HOSTAPD_CHANNEL_KEYS = ["channel", "chanlist", "acs_num_scans", "acs_exclude_dfs", "op_class",
  "vht_oper_chwidth", "vht_oper_centr_freq_seg0_idx", "vht_oper_centr_freq_seg1_idx",
  "he_oper_chwidth", "he_oper_centr_freq_seg0_idx", "he_oper_centr_freq_seg1_idx",
  "eht_oper_chwidth", "eht_oper_centr_freq_seg0_idx", "eht_oper_centr_freq_seg1_idx"];

class OrangePlatform extends Platform {

  constructor() {
    super();
    this.apStateAutomata = {wpaSupplicantPID: null, bands: {}};
    this.apStateAutomata.bands[BAND_24G] = {
      state: STATE_NORMAL,
      silenceStartTs: null,
      silenceEndTs: null,
      attemptedSSIDs: new Map(),
    };
    this.apStateAutomata.bands[BAND_5G] = {
      state: STATE_NORMAL,
      silenceStartTs: null,
      silenceEndTs: null,
      attemptedSSIDs: new Map(),
    }
    this.apPause = {};
    // per band, where the AP ran before a silence period stopped it
    this._pausedChandef = {};
    // per band, where the AP ran before channel switches moved it to the channel of an uplink the STA tried
    this._movedFromChandef = {};
    // bumped to drop the move-back retries scheduled before it
    this._restoreRetryGen = 0;
    // bands whose AP interfaces were deleted or recreated since hostapd last started
    this.apIntfReset = {};
    // per band, while a config sync runs: the channel the running AP is already on, as its config only catches up with it
    this.hostapdSyncKeep = {};
    // per band, the channel the pending restart may keep the AP on, taken from the sync that scheduled it, if any
    this.hostapdKeepRunning = {};
    this.apStateAutomataTask = setInterval(() => {
      this.checkAPStateAutomata().catch((err) => {
        log.error("Failed to check AP state automata", err.message);
      });
      this._clearStaleUplinkHold().catch((err) => {
        log.error(`${LOG_TAG_STA_AP} Failed to clear a stale uplink hold`, err.message);
      });
    }, 2000);
  }

  getName() {
    return "orange";
  }

  getDefaultNetworkJsonFile() {
    return `${__dirname}/files/default_setup.json`;
  }

  getMiniupnpdNftPath() {
    return `${this.getBinaryPath()}/u22/miniupnpd.nft`;
  }

  async getWlanVendor() {
    return "mt7996e";
  }

  async getWpaCliBinPath() {
    return "wpa_cli";
  }

  async getWpaPassphraseBinPath() {
    return "wpa_passphrase";
  }

  async ledNormalVisibleStart() {
    await execFile("curl", ["-s", `${firestatusBaseURL}/fire?name=firerouter&type=normal_visible`]).catch( (err) => {
      log.error("Failed to set LED as WAN normal visible");
    });
  }

  async ledNormalVisibleStop() {
    await execFile("curl", ["-s", `${firestatusBaseURL}/resolve?name=firerouter&type=normal_visible`]).catch( (err) => {
      log.error("Failed to set LED as WAN NOT normal visible");
    });
  }

  async ledAllNetworkDown() {
    await execFile("curl", ["-s", `${firestatusBaseURL}/fire?name=firerouter&type=network_down`]).catch( (err) => {
      log.error("Failed to set LED as WAN NOT normal visible");
    });
  }

  async ledAnyNetworkUp() {
    await execFile("curl", ["-s", `${firestatusBaseURL}/resolve?name=firerouter&type=network_down`]).catch( (err) => {
      log.error("Failed to set LED as WAN NOT normal visible");
    });
  }

  async overrideEthernetKernelModule() {
    
  }

  async configEthernet() {
    await this.setEthernetOffload("eth1","sg","scatter-gather","on");
    await this.setEthernetOffload("eth1","tso","TCP segmentation offload","on");
    await this.setEthernetOffload("eth1","gso","generic segmentation offload","on");
  }

  async resetEthernet() {
    // unnecessary at the moment
    return;
    await lock.acquire(LOCK_ETHERNET_RESET, async () => {
      // Check if mtketh_reset file exists, check timestamp, and run reset if more than 15 minutes have passed
      const mtkethResetFile = "/dev/shm/mtketh_reset";
      const currentTime = Math.floor(Date.now() / 1000); // current time in seconds
      const coolDownSeconds = 30 * 60;

      let shouldReset = false;
      const fileExists = await fsp.access(mtkethResetFile, fs.constants.F_OK).then(() => true).catch(() => false);

      if (!fileExists) {
        shouldReset = true;
      } else {
        // Read timestamp from file
        const prevTs = await fsp.readFile(mtkethResetFile, {encoding: "utf8"}).catch(() => null);
        if (prevTs) {
          const lastResetTime = parseInt(prevTs.trim(), 10);
          if (!isNaN(lastResetTime) && (currentTime - lastResetTime) > coolDownSeconds) {
            shouldReset = true;
          }
        } else {
          // If we can't read the file, reset anyway
          shouldReset = true;
        }
      }

      if (shouldReset) {
        log.info("Resetting ethernet");
        // these commands will trigger workqueue work to reset the dma ring
        await exec(`sudo bash -c "echo 2 > /sys/kernel/debug/mtketh/reset; echo 1 > /sys/kernel/debug/mtketh/reset"`).catch((err) => {
          log.error("Failed to run mtketh reset commands", err.message);
        });
        // Record current timestamp in the file
        await fsp.writeFile(mtkethResetFile, currentTime.toString()).catch((err) => {
          log.error("Failed to write mtketh_reset file", err.message);
        });
      }
    }).catch((err) => {
      log.error("Failed to reset ethernet", err.message);
    });
  }

  getWifiClientInterface() {
    return "wlan0";
  }

  getAPScanInterface() {
    return "wlan_ap_scan";
  }

  async _isWorldVersion() {
    try {
      const { stdout } = await execFile("sudo", ["xxd", "-u", "-p", "-l", "1", "-s", "0x20", "/dev/mtdblock2"]);
      return stdout.trim() === '77';
    } catch (err) {
      log.error(`Failed to check world version:`, err);
      return false;
    }
  }

  async _updateWifiKernelModule(includeCfg80211 = false) {
    const firerouter = r.getFireRouterHome();
    const kernelVersion = '6.6.104';
    const fileList = [
      {
        src: `${firerouter}/platform/orange/files/kernel_modules/${kernelVersion}/mt76.ko`,
        dst: `/lib/modules/${kernelVersion}/kernel/drivers/net/wireless/mediatek/mt76/mt76.ko`,
        restore: `/media/root-ro/lib/modules/${kernelVersion}/kernel/drivers/net/wireless/mediatek/mt76/mt76.ko`
      },
      {
        src: `${firerouter}/platform/orange/files/kernel_modules/${kernelVersion}/mt7996e_world.ko`,
        dst: `/lib/modules/${kernelVersion}/kernel/drivers/net/wireless/mediatek/mt76/mt7996/mt7996e.ko`,
        restore: `/media/root-ro/lib/modules/${kernelVersion}/kernel/drivers/net/wireless/mediatek/mt76/mt7996/mt7996e.ko`
      },
      {
        src: `${firerouter}/platform/orange/files/mt7987a-firewalla-powerlimit.dtbo`,
        dst: `/lib/firmware/mt7987a-firewalla-powerlimit.dtbo`,
        restore: ''
      }
    ];
    if (includeCfg80211) {
      fileList.push({
        src: `${firerouter}/platform/orange/files/kernel_modules/${kernelVersion}/cfg80211.ko`,
        dst: `/lib/modules/${kernelVersion}/kernel/net/wireless/cfg80211.ko`,
        restore: `/media/root-ro/lib/modules/${kernelVersion}/kernel/net/wireless/cfg80211.ko`
      });
    }
    try {
      const copied = await this._copyFilesWithIntegrity(fileList);
      if (!copied) return [];
      await execFile("sudo", ["depmod", "-a"]);
      return copied.map(f => f.dst.split('/').pop());
    } catch (err) {
      log.error(`Failed to update WiFi kernel module for world version:`, err);
      return [];
    }
  }

  async _setNapiPhyCpuAffinity() {
    try {
      const { stdout } = await exec(`ps -axo pid,comm | grep 'napi/phy'`);
      const procs = stdout.trim().split('\n')
        .map(line => {
          const m = line.trim().match(/^(\d+)\s+napi\/phy.*-(\d+)$/);
          return m ? { pid: m[1], suffix: parseInt(m[2]) } : null;
        })
        .filter(Boolean)
        .sort((a, b) => b.suffix - a.suffix);
      if (procs.length >= 2) {
        log.info(`Assigning CPU 3 to napi/phy process ${procs[0].pid}`);
        await execFile("sudo", ["taskset", "-acp", "3", procs[0].pid]);
        log.info(`Assigning CPU 0 to napi/phy process ${procs[1].pid}`);
        await execFile("sudo", ["taskset", "-acp", "0", procs[1].pid]);
      }
    } catch (err) {
      log.error(`Failed to set CPU affinity for napi/phy processes:`, err);
    }
  }

  async _reloadWifiKernelModule() {
    await exec(`sudo rmmod mt7996e; sudo modprobe mt7996e`);
    await this._setNapiPhyCpuAffinity();
  }

  async _reloadMt76KernelModule() {
    await exec(`sudo rmmod mt7996e; sudo rmmod mt76_connac_lib; sudo rmmod mt76; sudo modprobe mt76`);
  }

  async _reloadCfg80211KernelModule() {
    for (const mod of ['mt7996e', 'mt76_connac_lib', 'mt76', 'mac80211', 'cfg80211']) {
      await this.rmmodKernelModule(mod);
    }
    // modprobe mt7996e resolves and reloads cfg80211, mac80211, mt76_connac_lib, mt76 automatically
    await this.modprobeKernelModule('mt7996e');
    await this._setNapiPhyCpuAffinity();
  }

  // Only applicable to non-world version boxes with a non-US country selected: swaps in the
  // world-flavor cfg80211/mt76/mt7996e/DTBO to unlock the regulatory domain, then reloads the
  // WLAN kernel module chain. Returns true if the kernel modules were actually reloaded.
  async prepareWLANRegDomainChange(country) {
    if (!country || country === 'US') {
      return false;
    }
    if (await this._isWorldVersion()) {
      return false;
    }
    try {
      const updatedKos = await this._updateWifiKernelModule(true);
      if (!updatedKos.length) {
        return false;
      }
      log.info(`WLAN kernel modules updated for country ${country}, will reload cfg80211 kernel modules`);
      await this._reloadCfg80211KernelModule();
      return true;
    } catch (err) {
      log.error(`Failed to prepare WLAN regulatory domain change for country ${country}:`, err);
      return false;
    }
  }

  async overrideWLANKernelModule() {
    let updatedKos = [];
    if (await this._isWorldVersion()) {
      updatedKos = await this._updateWifiKernelModule();
    }
    // mt76 is the core module; reload it before _reloadWLANFirmware (which reloads mt7996e).
    if (updatedKos.includes('mt76.ko')) {
      await this._reloadMt76KernelModule();
    }
    const koReloaded = await this._reloadWLANFirmware();
    if ((updatedKos.includes('mt76.ko') || updatedKos.includes('mt7996e.ko')) && !koReloaded) {
      await this._reloadWifiKernelModule();
    }
  }

  async _isPatchSafe(patchUid) {
    const exists = p => fsp.access(p, fs.constants.F_OK).then(() => true).catch(() => false);
    const reloadFlagPath = `${FIRMWARE_PATCH_RELOAD}.${patchUid}`;
    if (!await exists(reloadFlagPath)) return true;
    const copyFlagPath = `${FIRMWARE_PATCH_COPY}.${patchUid}`;
    const safeFlagPath = `${FIRMWARE_PATCH_SAFE}.${patchUid}`;
    return (await exists(copyFlagPath)) || (await exists(safeFlagPath));
  }

  async _reloadWLANFirmware() {
    const srcDir = `${r.getFireRouterHome()}/platform/orange/files/firmware`;
    const dstDir = `/lib/firmware/mediatek/mt7996`;
    const restoreDir = `/media/root-ro/lib/firmware/mediatek/mt7996`;
    try {
      const binFiles = (await fsp.readdir(srcDir)).filter(f => f.endsWith('.bin')).sort();

      // read sha256 files to compute patchUid before copying
      const expectedHashes = {};
      for (const file of binFiles) {
        expectedHashes[file] = (await fsp.readFile(`${srcDir}/${file}.sha256`, 'utf8')).trim();
      }
      const patchUid = crypto.createHash('sha256')
        .update(binFiles.map(f => expectedHashes[f]).join(''))
        .digest('hex').slice(0, 16);

      if (!await this._isPatchSafe(patchUid)) {
        log.error(`Firmware patch ${patchUid} was previously attempted but did not survive, skipping`);
        return false;
      }

      await fsp.writeFile(`${FIRMWARE_PATCH_COPY}.${patchUid}`, '');

      const fileList = binFiles.map(file => ({
        src: `${srcDir}/${file}`,
        dst: `${dstDir}/${file}`,
        restore: `${restoreDir}/${file}`
      }));
      if (!await this._copyFilesWithIntegrity(fileList)) return false;

      await fsp.writeFile(`${FIRMWARE_PATCH_RELOAD}.${patchUid}`, '');
      await execFile("sync", []);
      await this._reloadWifiKernelModule();
      setTimeout(() => {
        fsp.writeFile(`${FIRMWARE_PATCH_SAFE}.${patchUid}`, '').catch(err =>
          log.error(`Failed to create firmware patch safe flag:`, err)
        );
      }, 10000);
      return true;
    } catch (err) {
      log.error(`Failed to override WLAN firmware:`, err);
      return false;
    }
  }

  _isPhysicalInterface(iface) {
    return ["eth0", "eth1"].includes(iface) || iface.startsWith("wlan");
  }

  // get interface permanent MAC address, only applicable to ethernet interfaces and wlan interfaces
  async getNativeAddress(iface, config) {
    if(!this._isPhysicalInterface(iface)) {
      return null;
    }
    switch (iface) {
      case "eth0": {
        const hexAddr = await this._getHexBaseAddress(ETH0_BASE);
        return hexAddr.toString(16).padStart(12, "0").match(/.{1,2}/g).join(":").toUpperCase();
      }
      case "eth1": {
        const hexAddr = await this._getHexBaseAddress(ETH1_BASE);
        return hexAddr.toString(16).padStart(12, "0").match(/.{1,2}/g).join(":").toUpperCase();
      }
      default: {
        return await this._getWLANAddress(iface, config.band);
      }
    }
  }

  getModelName() {
    return "Firewalla Orange";
  }

  // must kill ifplugd before changing orange mac address
  async setHardwareAddress(iface, hwAddr) {
    if(!this._isPhysicalInterface(iface)) {
      // for non-phy ifaces, use function from base class
      await super.setHardwareAddress(iface, hwAddr);
      return;
    }

    if(errCounter >= maxErrCounter) { // should not happen in production, just a self protection
      log.error("Skip set hardware address if too many errors on setting hardware address.");
      return;
    }

    if(hwAddr) {
      const activeMac = await this.getActiveMac(iface);
      if((activeMac && activeMac.toUpperCase()) === (hwAddr && hwAddr.toUpperCase())) {
        log.info(`Skip setting hwaddr of ${iface}, as it's already been configured.`);
        return;
      }
      await this._setHardwareAddress(iface, hwAddr);
    }
  }

  async _setHardwareAddress(iface, hwAddr) {
    log.info(`Setting ${iface} hwaddr to`, hwAddr);

    const ifplug = sensorLoader.getSensor("IfPlugSensor");
    if(ifplug) {
      await ifplug.stopMonitoringInterface(iface);
    }
    await execFile("sudo", ["ip", "link", "set", iface, "down"]);
    await execFile("sudo", ["ip", "link", "set", iface, "address", hwAddr]).catch((err) => {
      log.error(`Failed to set hardware address of ${iface} to ${hwAddr}`, err.message);
      errCounter++;
    });
    await execFile("sudo", ["ip", "link", "set", iface, "up"]);
    if(ifplug) {
      await ifplug.startMonitoringInterface(iface);
    }
  }

  async resetHardwareAddress(iface, config) {
    if(!this._isPhysicalInterface(iface)) {
      // for non-phy ifaces, use function from base class
      await super.resetHardwareAddress(iface, config);
      return;
    }

    const activeMac = await this.getActiveMac(iface);
    const nativeMac = await this.getNativeAddress(iface, config);
    if(!nativeMac) {
      log.error("Unable to get native mac for iface", iface);
      return;
    }

    if ((activeMac && activeMac.toUpperCase()) !== (nativeMac && nativeMac.toUpperCase())) {
      if(errCounter >= maxErrCounter) { // should not happen in production, just a self protection
        log.error(`Skip set hwaddr of ${iface} if too many errors on setting hardware address.`);
        return;
      }

      log.info(`Resetting the hwaddr of ${iface} back to factory default:`, nativeMac);
      await this._setHardwareAddress(iface, nativeMac);
    } else {
      log.info(`no need to reset hwaddr of ${iface}, it's already resetted.`);
    }
  }

  _markAPInterfaceReset(wlanIntfPlugin) {
    if (wlanIntfPlugin.name === this.getWifiClientInterface() || wlanIntfPlugin.name === this.getAPScanInterface())
      return;
    const band = _.get(wlanIntfPlugin, "networkConfig.band");
    // fwapc may spell 2.4 GHz as 2g, the hostapd restart is scheduled by BAND_24G
    if (band)
      this.apIntfReset[band === "2g" ? BAND_24G : band] = true;
  }

  async createWLANInterface(wlanIntfPlugin) {
    this._markAPInterfaceReset(wlanIntfPlugin);
    const macAddr = wlanIntfPlugin.networkConfig.hwAddr || await this._getWLANAddress(wlanIntfPlugin.name, wlanIntfPlugin.networkConfig.band);
    const phyName = await this._get80211PhyName();
    if (!phyName) {
      throw new Error("Failed to get 802.11 phy name");
    }
    if (!await wlanIntfPlugin.isInterfacePresent()) {
      await execFile("sudo", ["iw", "phy", phyName, "interface", "add", wlanIntfPlugin.name, "type", await this._getWLANInterfaceType(wlanIntfPlugin)]);
    }
    await execFile("sudo", ["ip", "link", "set", wlanIntfPlugin.name, "down"]).catch((err) => {});
    await execFile("sudo", ["ip", "link", "set", wlanIntfPlugin.name, "address", macAddr]).catch((err) => {});
  }

  // hostapd creates missing bss interfaces but not the primary one; false if it is still missing
  async _ensureAPInterface(intf) {
    const pl = require('../../plugins/plugin_loader.js');
    const intfPlugin = pl.getPluginInstance("interface", intf);
    if (!intfPlugin || await intfPlugin.isInterfacePresent())
      return true;
    log.warn(`hostapd primary interface ${intf} is missing, recreating it`);
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0)
        await util.delay(1000);
      await this.createWLANInterface(intfPlugin).catch((err) => {
        log.error(`Failed to recreate hostapd primary interface ${intf}`, err.message);
      });
      if (await intfPlugin.isInterfacePresent())
        return true;
    }
    return false;
  }

  async removeWLANInterface(wlanIntfPlugin) {
    this._markAPInterfaceReset(wlanIntfPlugin);
    await execFile("sudo", ["iw", "dev", wlanIntfPlugin.name, "del"]).catch((err) => {});
  }

  async _getWLANInterfaceType(wlanIntfPlugin) {
    if (wlanIntfPlugin.networkConfig.type)
      return wlanIntfPlugin.networkConfig.type;
    if (wlanIntfPlugin.name === this.getWifiClientInterface() || wlanIntfPlugin.name === this.getAPScanInterface())
      return "managed";
    return "__ap";
  }

  async _get80211PhyName() {
    const phyNames = await fsp.readdir(`/sys/class/ieee80211/`);
    if (!_.isEmpty(phyNames))
      return phyNames[0];
    return null;
  }

  async _getWLANAddress(intfName, band) {
    // base is for wlan0, 2.4g uses base + 1, 5g uses base + 2s
    if (intfName === this.getWifiClientInterface() || intfName === this.getAPScanInterface()) {
      let addr = await this._getHexBaseAddress(WLAN0_BASE);
      if (intfName === this.getAPScanInterface()) {
        addr += 0x060000000000;
      }
      return addr.toString(16).padStart(12, "0").match(/.{1,2}/g).join(":").toUpperCase();
    } else {
      let offset = 0;
      if (band === "2.4g" || band == "2g") {
        offset = 1;
      } else if (band === "5g") {
        offset = 2;
      }
      let addr = await this._getHexOffsetAddress(WLAN0_BASE, offset);
      const idx = await this._allocateIntfIndex(intfName, band);
      if (idx > 0)
        addr += 0x040000000000 * idx + 0x020000000000;
      return addr.toString(16).padStart(12, "0").match(/.{1,2}/g).join(":").toUpperCase();
    }
  }

  async _getHexOffsetAddress(base, offset) {
    const addr = await this._getHexBaseAddress(base);
    return addr + offset;
  }

  async _getHexBaseAddress(base) {
    let baseAddress = await rclient.getAsync(`base_mac_address:${base}`);
    if (!baseAddress) {
      baseAddress = await execFile("sudo", ["xxd", "-u", "-p", "-l", "6", "-s", String(base), "/dev/mtdblock2"]).then(result => result.stdout.trim().padStart(12, "0").match(/.{1,2}/g).join(":")).catch(() => {
        return null;
      });
      if (!baseAddress || !baseAddress.startsWith("20:6D:31")) {
        log.info(`Base address is invalid: ${baseAddress}, will generate a random base address.`);
        baseAddress = util.generateRandomMacAddress("20:6D:31");
      }
      await rclient.setAsync(`base_mac_address:${base}`, baseAddress);
    }
    return parseInt(baseAddress.split(":").join(""), 16);
  }

  // this function needs to be run sequentially
  async _allocateIntfIndex(intfName, band = "5g") {
    if (band == "2g")
      band = "2.4g";
    return await lock.acquire(LOCK_INTF_INDEX, async () => {
      let idx = await rclient.hgetAsync(`intf_index_hash:${band}`, intfName);
      if (idx) {
        const name = await rclient.hgetAsync(`index_intf_hash:${band}`, idx);
        if (name === intfName) {
          return idx;
        }
      }
      const pl = require('../../plugins/plugin_loader.js');
      for (let i = 0; i < 32; i++) {
        const name = await rclient.hgetAsync(`index_intf_hash:${band}`, i);
        if (!name || !pl.getPluginInstance("interface", name)) {
          await rclient.hsetAsync(`intf_index_hash:${band}`, intfName, i);
          await rclient.hsetAsync(`index_intf_hash:${band}`, i, intfName);
          return i;
        }
      }
      throw new Error("Failed to allocate interface index for " + intfName);
    });
  }

  isWLANManagedByAPC() {
    return true;
  }

  isHotplugSupported(intf) {
    const fixedIntfs = ["eth0", "eth1"];
    // all wlan interfaces are created by firerouter on orange, so they are not hotplug supported
    return !fixedIntfs.includes(intf) && !intf.startsWith("wlan");
  }

  isPDOSupported() {
    return true;
  }

  async loadPDOInfo() {
    const pdoInfoFile = `/dev/shm/pdo_info`;
    let pdoInfo = null;
    const fileExists = await fsp.access(pdoInfoFile, fs.constants.F_OK).then(() => true).catch(() => false);
    if (!fileExists) {
      const output = await execFile("sudo", [`${this.getFilesPath()}/get_pdo.sh`]).then(result => result.stdout).catch(() => null);
      if (!output) {
        log.error("Failed to get PDO info from script");
        return {};
      }
      await fsp.writeFile(pdoInfoFile, output);
      pdoInfo = output;
    } else {
      pdoInfo = await fsp.readFile(pdoInfoFile, {encoding: "utf8"}).catch(() => null);
    }
    if (!pdoInfo) {
      log.error("Failed to get PDO info from file");
      return {};
    }
    const lines = pdoInfo.split("\n");
    const result = {};
    for (const line of lines) {
      const [key, value] = line.split("=");
      result[key] = value;
    }
    /* sample pdo info
    PDO_IDX=0
    VOLTAGE=11400
    CURRENT=150
    POWER_TYPE=Fixed
    */
    return result;
  }

  getEffectivePowerMode(pdoInfo, configuredPowerMode) {
    // limit to power save mode if PDO is not supported or maximum power is less than or equal to 15W
    if (!_.isObject(pdoInfo))
      return constants.POWER_MODE_POWERSAVE;
    if (!_.has(pdoInfo, 'PDO_IDX') || pdoInfo.PDO_IDX == 0)
      return constants.POWER_MODE_POWERSAVE;
    const voltage = pdoInfo.VOLTAGE;
    const current = pdoInfo.CURRENT;
    if (isNaN(voltage) || isNaN(current))
      return constants.POWER_MODE_POWERSAVE;
    if (Number(voltage) / 1000 * Number(current) / 1000 <= 15)
      return constants.POWER_MODE_POWERSAVE;
    // reach here if PDO is supported and maximum power is greater than 15W, if configured power mode is ondemand, use performance mode by default
    if ((configuredPowerMode || constants.POWER_MODE_ONDEMAND) === constants.POWER_MODE_ONDEMAND)
      return constants.POWER_MODE_PERFORMANCE;
    // otherwise use configured power mode
    return configuredPowerMode || constants.POWER_MODE_PERFORMANCE;
  }

  getWpaSupplicantGlobalDefaultConfig() {
    return {};
  }

  getWpaSupplicantNetworkDefaultConfig() {
    return {};
  }

  async _mergeHostapdConfig(band) {
    const files = await fsp.readdir(`${r.getUserConfigFolder()}/hostapd/band_${band}`).catch((err) => []);
    const bssConfigs = [];
    const interfaceConfigs = [];
    for (const file of files) {
      if (!file.endsWith(`.conf`)) {
        continue;
      }
      const intf = file.replace(".conf", "");
      const parameters = await fsp.readFile(`${r.getUserConfigFolder()}/hostapd/band_${band}/${file}`, {encoding: 'utf8'}).then(content => content.split("\n").reduce((result, line) => {
        const sepIdx = line.indexOf("=");
        if (sepIdx !== -1) {
          result[line.slice(0, sepIdx)] = line.slice(sepIdx + 1);
        }
        return result;
      }, {})).catch(() => ({}));
      delete parameters.interface;
      let isPrimary = false;
      if (parameters.primary) {
        isPrimary = true;
        delete parameters.primary;
      }
      const configs = isPrimary ? interfaceConfigs : bssConfigs;
      if (isPrimary) {
        configs.push(`interface=${intf}`);
      } else {
        configs.push(`bss=${intf}`);
        configs.push(`bssid=${await this._getWLANAddress(intf, band)}`);
      }
      for (const key of Object.keys(parameters)) {
        configs.push(`${key}=${parameters[key]}`);
      }
      configs.push("");
    }
    return interfaceConfigs.concat(bssConfigs);
  }

  async enableHostapd(iface, parameters) {
    const band = parameters.hw_mode === "g" ? BAND_24G : BAND_5G;
    await fsp.writeFile(`${r.getUserConfigFolder()}/hostapd/band_${band}/${iface}.conf`, Object.keys(parameters).map(k => `${k}=${parameters[k]}`).join("\n"), {encoding: 'utf8'});
    this.scheduleHostapdRestart(band);
  }

  async disableHostapd(iface) {
    // this is just for backward compatibility, we don't need to stop firerouter_hostapd@${iface} in future releases
    await execFile("sudo", ["systemctl", "stop", `firerouter_hostapd@${iface}`]).catch((err) => {});
    for (const band of [BAND_24G, BAND_5G]) {
      const files = await fsp.readdir(`${r.getUserConfigFolder()}/hostapd/band_${band}`).catch((err) => []);
      if (files.includes(`${iface}.conf`)) {
        await fsp.unlink(`${r.getUserConfigFolder()}/hostapd/band_${band}/${iface}.conf`).catch((err) => {});
        this.scheduleHostapdRestart(band);
        break;
      }
    }
  }

  scheduleHostapdRestart(band) {
    // use a timer to avoid restarting hostapd too frequently
    if (hostapdRestartTasks[band]) {
      clearTimeout(hostapdRestartTasks[band]);
    }
    // a later schedule outside the sync replaces the mark, so only the sync's own restart can be skipped
    if (this.hostapdSyncKeep[band])
      this.hostapdKeepRunning[band] = this.hostapdSyncKeep[band];
    else
      delete this.hostapdKeepRunning[band];
    const task = setTimeout(() => {
      const pl = require('../../plugins/plugin_loader.js');
      // under the apply lock, as a reapply flushes and applies the band's hostapd instances one by one and a config merged in
      // between is empty or lacks the primary interface
      pl.acquireApplyLock(async () => {
        // clearTimeout cannot cancel a task already waiting for the lock, a later schedule does the work instead
        if (hostapdRestartTasks[band] !== task)
          return;
        delete hostapdRestartTasks[band];
        const keep = this.hostapdKeepRunning[band];
        delete this.hostapdKeepRunning[band];
        const confFile = `${r.getUserConfigFolder()}/hostapd/band_${band}.conf`;
        const runningConfigs = await fsp.readFile(confFile, {encoding: 'utf8'}).then(c => c.split("\n")).catch(() => []);
        let bssConfigs = await this._mergeHostapdConfig(band);
        let keptSTAChannel = false;
        if (!_.isEmpty(bssConfigs) && !this.apPause[band]) {
          const kept = await this._keepSTAChannel(band, bssConfigs, runningConfigs).catch((err) => {
            log.error(`Failed to check STA channel on band ${band}`, err.message);
            return null;
          });
          if (kept) {
            bssConfigs = kept;
            keptSTAChannel = true;
          } else {
            bssConfigs = await this._narrowToSTAChannel(band, bssConfigs).catch((err) => {
              log.error(`Failed to narrow the AP to the STA on band ${band}`, err.message);
              return null;
            }) || bssConfigs;
          }
        }
        if (_.isEmpty(bssConfigs)) {
          await fsp.unlink(`${r.getUserConfigFolder()}/hostapd/band_${band}.conf`).catch((err) => {});
          log.info(`Removed hostapd config on band ${band}, stopping hostapd service`);
          await execFile("sudo", ["systemctl", "stop", `firerouter_hostapd@band_${band}`]).catch((err) => {});
          return;
        }
        await fsp.writeFile(confFile, bssConfigs.join("\n"), {encoding: 'utf8'});
        if (this.apPause[band]) {
          log.info(`AP on band ${band} is paused, stop it`);
          await execFile("sudo", ["systemctl", "stop", `firerouter_hostapd@band_${band}`]).catch((err) => {});
          return;
        }
        // hostapd has to set up AP interfaces that were deleted or recreated under it, e.g. by a full reapply of the WLAN plugins
        if (keep && !this.apIntfReset[band] && await this._isAPRunningAt(bssConfigs, keep) && await this._areAPsBridged(bssConfigs)) {
          // a restart would disconnect the AP's clients and the STA on the same radio for a channel the AP is already on
          log.info(`Updated hostapd config on band ${band}, hostapd already runs on its channel, skip restarting it`);
          return;
        }
        // the kept keys are the channel hostapd runs on, a running config that is ACS has other ones for the same channel
        const primaryLine = bssConfigs.find(l => l.startsWith("interface="));
        if (keptSTAChannel && !this.apIntfReset[band] && _.isEqual(this._withoutChannelKeys(bssConfigs), this._withoutChannelKeys(runningConfigs))
          && primaryLine && await this._getChandef(primaryLine.substring("interface=".length)) && await this._areAPsBridged(bssConfigs)) {
          log.info(`Updated hostapd config on band ${band}, only its channel differed from the running one, skip restarting it`);
          return;
        }
        if (keptSTAChannel)
          log.info(`Kept the running channel on band ${band} but restarting hostapd:`, await this._keptRestartReason(band, bssConfigs, runningConfigs));
        log.info(`Updated hostapd config on band ${band}, restarting hostapd service`);
        // stop first: the old hostapd deletes its bss interfaces on exit, which may include the new primary
        try {
          await execFile("sudo", ["systemctl", "stop", `firerouter_hostapd@band_${band}`]);
        } catch (err) {
          // the old hostapd may still run; the next Wi-Fi change on the band restarts it
          log.error(`Failed to stop hostapd on band ${band}, skip restarting it`, err.message);
          return;
        }
        const primary = bssConfigs.find(line => line.startsWith("interface="));
        if (primary && !await this._ensureAPInterface(primary.substring("interface=".length))) {
          log.error(`hostapd primary interface on band ${band} could not be created, keep hostapd stopped`);
          return;
        }
        // an uplink join can pause the AP outside the apply lock while it is stopped
        if (this.apPause[band]) {
          log.info(`AP on band ${band} was paused during the restart, keep it stopped`);
          return;
        }
        delete this.apIntfReset[band];
        delete this._pausedChandef[band];
        if (!keptSTAChannel)
          delete this._movedFromChandef[band];
        await execFile("sudo", ["systemctl", "start", `firerouter_hostapd@band_${band}`]).catch((err) => {});
        if (band === BAND_5G && primary)
          await this.skipCACWithinSTAChannel(primary.substring("interface=".length)).catch((err) => {
            log.error(`Failed to check CAC on band ${band}`, err.message);
          });
      });
    }, 2000);
    hostapdRestartTasks[band] = task;
  }

  // whether the AP can start on the chandef without a CAC
  async _isChandefUsableNow(band, chandef) {
    if (band === BAND_24G)
      return true;
    return this._isRangeCACFree(await this._getChannelStates(), chandef.center1 - chandef.width / 2 + 10, chandef.width);
  }

  // whether every 20 MHz channel from the one at freq over width needs no CAC: not a DFS channel, or one whose CAC is done
  _isRangeCACFree(states, freq, width) {
    return _.range(freq, freq + width, 20).every(f => states.hasOwnProperty(f) && (states[f] === null || states[f] === "available"));
  }

  _hasWifiWAN() {
    const pl = require('../../plugins/plugin_loader.js');
    const wlanIntf = pl.getPluginInstance("interface", this.getWifiClientInterface());
    return Boolean(wlanIntf && wlanIntf.isWAN && wlanIntf.isWAN() && !_.isEmpty(_.get(wlanIntf, "networkConfig.wpaSupplicant.networks")));
  }

  // why a config that keeps the running channel still restarts hostapd, for the log
  async _keptRestartReason(band, bssConfigs, runningConfigs) {
    if (this.apIntfReset[band])
      return "AP interfaces were recreated";
    if (!await this._areAPsBridged(bssConfigs))
      return "an AP interface is out of its bridge";
    const next = this._withoutChannelKeys(bssConfigs);
    const prev = this._withoutChannelKeys(runningConfigs);
    const diffs = [];
    for (const header of _.union(Object.keys(next), Object.keys(prev))) {
      const a = next[header] || {};
      const b = prev[header] || {};
      for (const key of _.union(Object.keys(a), Object.keys(b)))
        if (a[key] !== b[key])
          diffs.push(`${header} ${key}: ${/pass|psk|key|secret/i.test(key) ? "(hidden)" : `${b[key]} -> ${a[key]}`}`);
    }
    return diffs.join("; ") || "unknown";
  }

  // hostapd adds its interfaces to their bridges when it starts, a bridge recreated since then lost them
  async _areAPsBridged(bssConfigs) {
    const sections = this._hostapdSections(bssConfigs);
    for (const header of Object.keys(sections)) {
      const bridge = sections[header].bridge;
      if (!bridge)
        continue;
      const intf = header.substring(header.indexOf("=") + 1);
      const master = await fsp.readlink(`/sys/class/net/${intf}/master`).catch(() => null);
      if (!master || master.split("/").pop() !== bridge)
        return false;
    }
    return true;
  }

  // the sections of a merged hostapd config without what sets the channel and width
  _withoutChannelKeys(lines) {
    const sections = this._hostapdSections(lines);
    for (const section of Object.values(sections))
      this._setSectionChannelKeys(section, {}, "");
    return sections;
  }

  // section header ("interface=..." or "bss=...") -> {key: value} of a merged hostapd config
  _hostapdSections(lines) {
    const sections = {};
    let current = null;
    for (const line of lines) {
      if (line.startsWith("interface=") || line.startsWith("bss=")) {
        current = sections[line] = {};
        continue;
      }
      const idx = line.indexOf("=");
      if (current && idx > 0)
        current[line.slice(0, idx)] = line.slice(idx + 1);
    }
    return sections;
  }

  // the channel and width keys of a section for the channel hostapd runs on, for a running config that is ACS. Only the
  // width families the section already sets are written
  // shortGI40: whether the configs this replaces enable the short guard interval at 40 MHz
  _chandefChannelKeys(band, chandef, section, shortGI40) {
    const keys = {channel: String(chandef.channel)};
    const centerChannel = band === BAND_5G ? (chandef.center1 - 5000) / 5 : (chandef.center1 - 2407) / 5;
    const chwidth = chandef.width >= 160 ? 2 : chandef.width >= 80 ? 1 : 0;
    for (const family of ["vht", "he", "eht"]) {
      if (!section.hasOwnProperty(`${family}_oper_chwidth`))
        continue;
      keys[`${family}_oper_chwidth`] = String(chwidth);
      if (chwidth > 0)
        keys[`${family}_oper_centr_freq_seg0_idx`] = String(centerChannel);
    }
    // the secondary 20 MHz channel is above the primary at an even position of its 40 MHz pair
    let ht40 = "";
    if (chandef.width >= 40)
      ht40 = band === BAND_24G ? (chandef.center1 > chandef.freq ? "[HT40+]" : "[HT40-]")
        : (((chandef.freq - (chandef.freq >= 5745 ? 5745 : 5180)) / 20) % 2 === 0 ? "[HT40+]" : "[HT40-]");
    if (chandef.width >= 40 && shortGI40)
      ht40 += "[SHORT-GI-40]";
    return {keys, ht40};
  }

  // a config converted before the STA connected, e.g. while a Wi-Fi WAN is being added, puts the AP on ACS or another channel.
  // Restarting hostapd with it takes the radio off the STA's channel for the ACS scan and a DFS CAC that cannot start beside the
  // STA, and an ACS restart of an AP the STA does not share a band with only drops its clients, maybe for a CAC. The config
  // keeps the channel hostapd runs on if that is the STA's channel, or any channel when the config is ACS and the STA is on
  // another band; the sync after the STA connected converts it again. null if nothing is kept
  async _keepSTAChannel(band, bssConfigs, runningConfigs) {
    const sections = this._hostapdSections(bssConfigs);
    const running = this._hostapdSections(runningConfigs);
    const primary = Object.keys(sections).find(h => h.startsWith("interface="));
    if (!primary || !running[primary])
      return null;
    let live = await this._getChandef(primary.substring("interface=".length));
    const configured = Number(sections[primary].channel) || 0;
    const sta = await this._getChandef(this.getWifiClientInterface());
    // an AP stopped for a silence period the STA ended on another band comes back where it ran, if that needs no CAC, rather
    // than on an ACS pick that may need a full one
    if (!live && !configured && !(sta && (sta.freq >= 5000 ? BAND_5G : BAND_24G) === band) && this._pausedChandef[band]
      && await this._isChandefUsableNow(band, this._pausedChandef[band]))
      live = this._pausedChandef[band];
    if (!live)
      return null;
    if (sta && (sta.freq >= 5000 ? BAND_5G : BAND_24G) === band) {
      // a width other than the STA's is left to the sync after the STA connected, which widens or restarts the AP
      if (configured === sta.channel || live.freq !== sta.freq)
        return null;
    } else if (configured || !this._hasWifiWAN()) {
      // with a Wi-Fi WAN the config is ACS whenever the STA is not connected, and the AP follows the STA once it is, while
      // an ACS without one is what the AP is set to
      return null;
    }
    // a running config on the live channel is what hostapd runs, while an ACS one only says where it may go, and a channel
    // switch, e.g. ahead of a new uplink, leaves a fixed one behind the AP
    const runningChannel = Number(running[primary].channel) || 0;
    for (const header of Object.keys(sections)) {
      const section = sections[header];
      const old = running[header] || running[primary];
      if (runningChannel === live.channel)
        this._setSectionChannelKeys(section, _.pick(old, HOSTAPD_CHANNEL_KEYS), ((old.ht_capab || "").match(HT_WIDTH_FLAGS_RE) || []).join(""));
      else
        this._setSectionChandef(band, section, live, old.ht_capab);
    }
    log.info(`${LOG_TAG_STA_AP} hostapd config on band ${band} is on channel ${configured || "auto"} while the AP runs on channel ${live.channel}, keeping it`);
    return this._hostapdLines(sections);
  }

  // replaces what sets the channel and width of a section
  _setSectionChannelKeys(section, keys, ht40) {
    for (const key of HOSTAPD_CHANNEL_KEYS)
      delete section[key];
    Object.assign(section, keys);
    if (section.hasOwnProperty("ht_capab"))
      section.ht_capab = section.ht_capab.replace(HT_WIDTH_FLAGS_RE, "") + ht40;
  }

  // puts a section on the chandef. oldHtCapab: the ht_capab of the config this replaces, for its short guard interval at 40 MHz
  _setSectionChandef(band, section, chandef, oldHtCapab) {
    const shortGI40 = /\[SHORT-GI-40\]/.test(`${section.ht_capab || ""}${oldHtCapab || ""}`);
    const {keys, ht40} = this._chandefChannelKeys(band, chandef, section, shortGI40);
    this._setSectionChannelKeys(section, keys, ht40);
  }

  // a merged hostapd config from its sections
  _hostapdLines(sections) {
    const lines = [];
    for (const header of Object.keys(sections)) {
      lines.push(header);
      for (const key of Object.keys(sections[header]))
        lines.push(`${key}=${sections[header][key]}`);
      lines.push("");
    }
    return lines;
  }

  // the STA shares the radio and its traffic stops during a CAC, which a range wider than the STA's needs after the AP was
  // stopped: an AP configured wider than the STA on its channel takes the STA's width, as fwapc sets it. null if unchanged
  async _narrowToSTAChannel(band, bssConfigs) {
    if (band !== BAND_5G)
      return null;
    const sta = await this._getChandef(this.getWifiClientInterface());
    if (!sta || sta.freq < 5000)
      return null;
    const sections = this._hostapdSections(bssConfigs);
    const primary = Object.keys(sections).find(h => h.startsWith("interface="));
    const configured = primary && this._sectionChandef(sections[primary]);
    if (!configured || configured.channel !== sta.channel || configured.width <= sta.width)
      return null;
    for (const section of Object.values(sections))
      this._setSectionChandef(band, section, sta);
    log.info(`${LOG_TAG_STA_AP} ${configured.width} MHz AP on band ${band} is wider than the ${sta.width} MHz STA, narrowing it to the STA`);
    return this._hostapdLines(sections);
  }

  // the channel and the 80 or 160 MHz width a 5G section sets, null for ACS or a narrower width
  _sectionChandef(section) {
    const channel = Number(section.channel) || 0;
    const width = {"1": 80, "2": 160}[section.vht_oper_chwidth || section.he_oper_chwidth];
    if (!channel || !width)
      return null;
    return {channel, width};
  }

  async _isAPRunningAt(bssConfigs, chandef) {
    const primary = bssConfigs.find(l => l.startsWith("interface="));
    const live = primary && await this._getChandef(primary.substring("interface=".length));
    return Boolean(live) && live.freq === chandef.freq && live.width === chandef.width;
  }

  // called with LOCK_AP_STATE_AUTOMATA held
  // chandef: where the AP ran, to come back there if the STA does not join this band
  _enterSilence(band, chandef) {
    // an AP moved for an earlier uplink attempt comes back where it ran before that move
    const origin = this._movedFromChandef[band] || chandef;
    delete this._movedFromChandef[band];
    if (origin)
      this._pausedChandef[band] = origin;
    const stateAutomata = this.apStateAutomata.bands[band];
    stateAutomata.state = STATE_AP_SILENCE;
    stateAutomata.silenceStartTs = Date.now();
    stateAutomata.silenceEndTs = Date.now() + 45000;
    this.pauseAP(band);
  }

  pauseAP(band) {
    this.apPause[band] = true;
    this.scheduleHostapdRestart(band);
  }

  resumeAP(band) {
    delete this.apPause[band];
    this.scheduleHostapdRestart(band);
  }

  // the interface= line of the merged hostapd config is the one hostapd_cli controls the band through
  // an SSID whose attempt holds the AP off or moves it, counted once per silence period, the attempt that started it included
  _recordAttempt(stateAutomata, ssid) {
    const attempted = stateAutomata.attemptedSSIDs.get(`${ssid}`);
    if (attempted && stateAutomata.state === STATE_AP_SILENCE && attempted.ts >= (stateAutomata.silenceStartTs || 0))
      return attempted;
    const record = {ts: Date.now(), count: attempted ? attempted.count + 1 : 1};
    stateAutomata.attemptedSSIDs.set(`${ssid}`, record);
    return record;
  }

  // how long after its last attempt an SSID that has not connected is not held off for again
  _attemptBackoff(count) {
    const pl = require('../../plugins/plugin_loader.js');
    const routingPlugin = pl.getPluginInstance("routing", "global");
    const otherWANs = ((routingPlugin && routingPlugin.getActiveWANPlugins && routingPlugin.getActiveWANPlugins()) || [])
      .filter(p => p && p.name !== this.getWifiClientInterface());
    const max = otherWANs.length > 0 ? ATTEMPT_BACKOFF_MAX : ATTEMPT_BACKOFF_MAX_OFFLINE;
    return Math.min(ATTEMPT_BACKOFF_BASE * Math.pow(2, Math.max(count - 1, 0)), max);
  }

  async _getPrimaryAPInterface(band) {
    const content = await fsp.readFile(`${r.getUserConfigFolder()}/hostapd/band_${band}.conf`, {encoding: 'utf8'}).catch(() => "");
    const match = content.match(/^interface=(\S+)$/m);
    return match ? match[1] : null;
  }

  // null if the interface is not on a channel, e.g. its hostapd is stopped
  // wpa_state of the STA, e.g. COMPLETED or AUTHENTICATING, null if wpa_supplicant does not answer
  async _getWpaState(intf) {
    return execFile("sudo", [await this.getWpaCliBinPath(), "-p", `${r.getRuntimeFolder()}/wpa_supplicant/${intf}`, "-i", intf, "status"])
      .then(res => (res.stdout.match(/^wpa_state=(\S+)/m) || [])[1] || null).catch(() => null);
  }

  async _getChandef(intf) {
    const output = await execFile("iw", ["dev", intf, "info"]).then(result => result.stdout).catch(() => "");
    const match = output.match(/channel (\d+) \((\d+) MHz\), width: (\d+) MHz[^,]*, center1: (\d+) MHz/);
    if (!match)
      return null;
    return {channel: Number(match[1]), freq: Number(match[2]), width: Number(match[3]), center1: Number(match[4])};
  }

  // enabled channels of the radio by frequency, with the DFS state ("usable", "available" or "unavailable") of those that need DFS
  async _getChannelStates() {
    const phyName = await this._get80211PhyName();
    const output = await execFile("iw", ["phy", phyName, "channels"]).then(result => result.stdout).catch(() => "");
    const states = {};
    let freq = null;
    for (const line of output.split("\n")) {
      const freqMatch = line.match(/\* (\d+) MHz \[\d+\]/);
      if (freqMatch) {
        freq = line.includes("disabled") ? null : Number(freqMatch[1]);
        if (freq)
          states[freq] = null;
        continue;
      }
      const stateMatch = line.match(/DFS state: (\w+)/);
      if (stateMatch && freq)
        states[freq] = stateMatch[1];
    }
    return states;
  }

  // chan_switch arguments for the widest bandwidth up to maxWidth that needs no CAC, null if the primary channel itself needs one.
  // 80 MHz at most, a wider AP than the uplink would not fit the STA's channel and most uplinks use 80 MHz
  async _getCSAArgs(band, freq, maxWidth) {
    if (band === BAND_24G)
      return [String(freq), "ht", "he"];
    const states = await this._getChannelStates();
    // 20 MHz channels are aligned to 5180 up to 144 and to 5745 from 149 on, e.g. 5180-5240 is the 80 MHz block of 36-48
    const base = freq >= 5745 ? 5745 : 5180;
    for (const width of [80, 40, 20].filter(w => w <= Math.min(maxWidth || 20, 80))) {
      const blockStart = freq - ((freq - base) % width);
      if (!this._isRangeCACFree(states, blockStart, width))
        continue;
      if (width === 20)
        return [String(freq), "ht", "vht", "he"];
      const center = blockStart + width / 2 - 10;
      const secOffset = ((freq - base) % 40) === 0 ? 1 : -1;
      return [String(freq), `sec_channel_offset=${secOffset}`, `center_freq1=${center}`, `bandwidth=${width}`, "ht", "vht", "he"];
    }
    return null;
  }

  // chan_switch arguments for exactly the chandef, e.g. one the AP or the STA runs on
  _chandefCSAArgs(band, chandef) {
    const modes = band === BAND_24G ? ["ht", "he"] : ["ht", "vht", "he"];
    if (chandef.width <= 20)
      return [String(chandef.freq), ...modes];
    const base = chandef.freq >= 5745 ? 5745 : 5180;
    const secOffset = band === BAND_24G ? (chandef.center1 > chandef.freq ? 1 : -1) : (((chandef.freq - base) % 40) === 0 ? 1 : -1);
    return [String(chandef.freq), `sec_channel_offset=${secOffset}`, `center_freq1=${chandef.center1}`, `bandwidth=${chandef.width}`, ...modes];
  }

  // after the STA connected: the AP takes the STA's width, and without a silence period, whose end would have converted the
  // config again, the hostapd config follows the STA, as a reapply that converted it before the STA moved may have restarted
  // hostapd on the old channel, and a channel switch left the hostapd config behind the running AP
  async _followSTAChannel() {
    // first, as it needs no config lock and the AP's clients have no downlink until the AP is as wide as the STA
    const restartBand = await this._widenAPToSTA();
    // before the sync, which keeps an AP on the channel it runs on
    await this._restoreMovedAP().catch((err) => {
      log.error(`${LOG_TAG_STA_AP} Failed to move the AP back to its channel`, err.message);
    });
    const silent = [BAND_24G, BAND_5G].some(band => this.apStateAutomata.bands[band].state === STATE_AP_SILENCE);
    if (!silent) {
      const ncm = require('../../core/network_config_mgr.js');
      await ncm.acquireConfigRWLock(async () => {
        const currentConfig = await ncm.getActiveConfig();
        if (!currentConfig)
          return;
        // the AP already runs on the STA's channel and width after a channel switch or widening, its config only catches up
        const sta = await this._getChandef(this.getWifiClientInterface());
        const staBand = sta && (sta.freq >= 5000 ? BAND_5G : BAND_24G);
        if (sta) {
          const apIntf = await this._getPrimaryAPInterface(staBand);
          const ap = apIntf && await this._getChandef(apIntf);
          if (ap && ap.freq === sta.freq && ap.width === sta.width)
            this.hostapdSyncKeep[staBand] = {freq: sta.freq, width: sta.width};
        }
        const applied = await this._applyHostapdConfig(currentConfig).catch((err) => {
          log.error(`${LOG_TAG_STA_AP} Failed to apply hostapd config`, err.message);
          return false;
        }).finally(() => {
          this.hostapdSyncKeep = {};
        });
        if (!applied) {
          log.warn(`${LOG_TAG_STA_AP} Applying only hostapd for the STA channel failed, reapplying current config`);
          await ncm.tryApplyConfig(currentConfig).catch((err) => {
            log.error(`${LOG_TAG_STA_AP} Failed to reapply current config`, err.message);
          });
        }
      });
    }
    // the sync restarts it if the config changed, otherwise the AP still has to come up at the STA's width
    if (restartBand)
      this.scheduleHostapdRestart(restartBand);
  }

  // kept: the switch keeps its new uplink, otherwise it failed or was a test only one and restored the previous setup
  async onSwitchWifiFinished(intf, kept) {
    if (intf !== this.getWifiClientInterface())
      return;
    const mode = kept ? RESTORE_KEPT : RESTORE_REVERTED;
    // no connection may follow to try again, e.g. without a previous uplink
    const gen = this._restoreRetryGen;
    const retry = (left) => setTimeout(() => {
      // a config apply has since started a new uplink, whose connection decides
      if (gen !== this._restoreRetryGen)
        return;
      const ncm = require('../../core/network_config_mgr.js');
      const pl = require('../../plugins/plugin_loader.js');
      // a switch or a config apply may move the AP for its uplink meanwhile, the attempt is not counted
      if (ncm.isSwitchingWifi() || pl.isApplyInProgress()) {
        retry(left);
        return;
      }
      this._restoreMovedAP(mode).then((pending) => {
        if (pending && left > 1)
          retry(left - 1);
      }).catch((err) => {
        log.error(`${LOG_TAG_STA_AP} Failed to move the AP back to its channel`, err.message);
      });
    }, RESTORE_RETRY_INTERVAL);
    // a reverted switch has the STA rejoin its previous uplink right away, which a channel switch on the radio breaks: that
    // connection moves the AP back, otherwise the retries. They run even with nothing recorded yet, an authentication may still
    // be moving the AP, and queue behind it on the AP state lock
    if (mode === RESTORE_REVERTED || await this._restoreMovedAP(mode))
      retry(RESTORE_RETRY_COUNT);
  }

  // an AP moved for an uplink the STA did not join on its band goes back to where it ran, with its width. On the STA's band
  // the AP follows the STA, and where it ran is dropped, unless a running switch may still revert, e.g. a test only one.
  // Once a switch reverted, the STA leaving the uplink is not waited for. true if a band is still to be moved back
  async _restoreMovedAP(mode = RESTORE_CONNECTED) {
    return lock.acquire(LOCK_AP_STATE_AUTOMATA, async () => {
      if (_.isEmpty(this._movedFromChandef))
        return false;
      // a channel switch on the radio breaks a join of the STA, after a reverted switch its connection moves the AP back
      const joining = async () => mode === RESTORE_REVERTED && WPA_JOINING_STATES.includes(await this._getWpaState(this.getWifiClientInterface()));
      if (await joining())
        return true;
      const sta = await this._getChandef(this.getWifiClientInterface());
      if (!sta && mode !== RESTORE_REVERTED)
        return false;
      const staBand = sta && (sta.freq >= 5000 ? BAND_5G : BAND_24G);
      const ncm = require('../../core/network_config_mgr.js');
      for (const band of Object.keys(this._movedFromChandef)) {
        const from = this._movedFromChandef[band];
        if (band === staBand) {
          // still on the uplink the switch reverted, moving the AP off its channel would stop the AP
          if (mode === RESTORE_REVERTED && sta.freq !== from.freq)
            continue;
          if (mode === RESTORE_CONNECTED && ncm.isSwitchingWifi())
            continue;
          if (mode !== RESTORE_REVERTED) {
            delete this._movedFromChandef[band];
            continue;
          }
        }
        // a stopped AP comes back from its silence period on its own
        if (this.apStateAutomata.bands[band].state !== STATE_NORMAL) {
          delete this._movedFromChandef[band];
          continue;
        }
        const apIntf = await this._getPrimaryAPInterface(band);
        const ap = apIntf && await this._getChandef(apIntf);
        if (!ap || (ap.freq === from.freq && ap.width === from.width)) {
          delete this._movedFromChandef[band];
          continue;
        }
        if (!await this._isChandefUsableNow(band, from)) {
          log.info(`${LOG_TAG_STA_AP} Channel ${from.channel} needs a CAC, AP band ${band} stays on channel ${ap.channel}`);
          delete this._movedFromChandef[band];
          continue;
        }
        // the STA may join another channel of the band meanwhile, a switch away from it would stop the AP
        const staGuard = async () => {
          if (await joining())
            return false;
          const now = await this._getChandef(this.getWifiClientInterface());
          return now && (now.freq >= 5000) === (band === BAND_5G) && now.freq !== from.freq ? false : undefined;
        };
        if (await this._chanSwitch(apIntf, this._chandefCSAArgs(band, from), staGuard) && await this._waitForAPFreq(apIntf, from.freq, from.width)) {
          log.info(`${LOG_TAG_STA_AP} AP band ${band} moved back from channel ${ap.channel} to channel ${from.channel} at ${from.width} MHz`);
          delete this._movedFromChandef[band];
        } else {
          // kept for the next connection or failed switch to try again
          log.warn(`${LOG_TAG_STA_AP} Failed to move AP band ${band} back to channel ${from.channel}, it stays on channel ${ap.channel}`);
        }
      }
      return !_.isEmpty(this._movedFromChandef);
    });
  }

  // the radio's channel context takes the wider of the STA and the AP, and the AP's associated clients lose their downlink
  // when it widens under them (mt7996), so the AP is switched to the STA's width. A CAC this needs is skipped, as the range
  // is the channel the uplink AP already operates on; the AP's clients reconnect once
  // the band to restart once its config follows the STA if the AP could not be widened
  async _widenAPToSTA() {
    return lock.acquire(LOCK_AP_STATE_AUTOMATA, async () => {
      const sta = await this._getChandef(this.getWifiClientInterface());
      if (!sta || sta.width <= 20)
        return;
      const band = sta.freq >= 5000 ? BAND_5G : BAND_24G;
      if (this.apStateAutomata.bands[band].state !== STATE_NORMAL)
        return;
      const apIntf = await this._getPrimaryAPInterface(band);
      const ap = apIntf && await this._getChandef(apIntf);
      if (!ap || ap.freq !== sta.freq || ap.width >= sta.width)
        return;
      const hostapdCli = ["hostapd_cli", "-p", `${r.getRuntimeFolder()}/hostapd`, "-i", apIntf];
      log.info(`${LOG_TAG_STA_AP} AP band ${band} is ${ap.width} MHz under a ${sta.width} MHz STA, widening it`);
      if (!await this._chanSwitch(apIntf, this._chandefCSAArgs(band, sta))) {
        log.warn(`${LOG_TAG_STA_AP} Failed to widen AP band ${band} to ${sta.width} MHz, it restarts once its config follows the STA`);
        return band;
      }
      for (let i = 0; i < 25; i++) {
        await util.delay(200);
        const state = await execFile("sudo", [...hostapdCli, "status"])
          .then(res => (res.stdout.match(/^state=(\S+)/m) || [])[1]).catch(() => null);
        if (state === "DFS") {
          await this.skipDFSCAC();
          continue;
        }
        const widened = await this._getChandef(apIntf);
        if (state === "ENABLED" && widened && widened.width === sta.width)
          return;
      }
      // narrower than the STA its clients have no downlink, a restart brings it up at its configured width
      log.warn(`${LOG_TAG_STA_AP} AP band ${band} did not come back at ${sta.width} MHz, it restarts once its config follows the STA`);
      return band;
    });
  }

  // wpa_supplicant tries the saved uplinks one after another, and joining one on another channel of the band while the AP
  // switches makes hostapd stop the AP. A STA that is not associated is held off until func is done
  async _withSTAPaused(func) {
    const wlanIntf = this.getWifiClientInterface();
    const wpaCli = ["sudo", await this.getWpaCliBinPath(), "-p", `${r.getRuntimeFolder()}/wpa_supplicant/${wlanIntf}`, "-i", wlanIntf];
    const paused = !await this._getChandef(wlanIntf);
    if (paused)
      await execFile(wpaCli[0], [...wpaCli.slice(1), "disconnect"]).catch(() => {});
    try {
      return await func();
    } finally {
      if (paused)
        await execFile(wpaCli[0], [...wpaCli.slice(1), "reconnect"]).catch(() => {});
    }
  }

  // the radio rejects a switch while it scans, and wpa_supplicant keeps scanning while it looks for an uplink
  async _abortScans() {
    const wpaCli = await this.getWpaCliBinPath();
    await Promise.all([this.getWifiClientInterface(), this.getAPScanInterface()].map(intf =>
      execFile("sudo", [wpaCli, "-p", `${r.getRuntimeFolder()}/wpa_supplicant/${intf}`, "-i", intf, "abort_scan"]).catch(() => {})));
  }

  // send a channel switch, retrying while the radio rejects it. beforeAttempt may return a value to give up with instead.
  // true once hostapd accepted it, false if it kept rejecting it
  async _chanSwitch(apIntf, args, beforeAttempt = async () => undefined) {
    for (let i = 0; i < 10; i++) {
      if (i > 0)
        await util.delay(300);
      const early = await beforeAttempt();
      if (early !== undefined)
        return early;
      await this._abortScans();
      const accepted = await execFile("sudo", ["hostapd_cli", "-p", `${r.getRuntimeFolder()}/hostapd`, "-i", apIntf, "chan_switch", "5", ...args])
        .then(res => res.stdout.trim() === "OK").catch(() => false);
      if (accepted)
        return true;
    }
    return false;
  }

  // move the AP of the band to the STA's frequency with a channel switch announcement, so its clients follow it.
  // true if moved, null if the STA meanwhile joined the AP's channel and nothing is needed, false if the AP has to be stopped instead
  async _switchAPChannel(band, apIntf, freq, apChandef) {
    const args = await this._getCSAArgs(band, freq, apChandef.width);
    if (!args) {
      log.info(`${LOG_TAG_STA_AP} Frequency ${freq} needs a CAC, cannot switch AP channel on band ${band}`);
      return false;
    }
    const wpaCli = await this.getWpaCliBinPath();
    // wpa_supplicant tries several uplinks in a row, by the time an attempt is handled the STA may have joined another one on
    // this radio, and hostapd stops the AP after accepting a switch away from the STA's channel
    const staGuard = async () => {
      const staChandef = await this._getChandef(this.getWifiClientInterface());
      if (!staChandef || (staChandef.freq >= 5000) !== (band === BAND_5G))
        return undefined;
      const apChandef = await this._getChandef(apIntf);
      if (apChandef && apChandef.freq === staChandef.freq) {
        log.info(`${LOG_TAG_STA_AP} STA already joined ${staChandef.freq} on band ${band} where the AP is, ignore the attempt on ${freq}`);
        return null;
      }
      log.info(`${LOG_TAG_STA_AP} STA is on ${staChandef.freq} on band ${band}, cannot switch AP channel`);
      return false;
    };
    const accepted = await this._chanSwitch(apIntf, args, staGuard);
    if (accepted !== true) {
      if (accepted === false)
        log.warn(`${LOG_TAG_STA_AP} Channel switch to ${freq} not done on ${apIntf}`);
      return accepted;
    }
    if (!await this._waitForAPFreq(apIntf, freq)) {
      log.warn(`${LOG_TAG_STA_AP} Channel switch to ${freq} did not complete on ${apIntf}`);
      return false;
    }
    // the first channel it was moved from, an attempt may move it several times
    if (!this._movedFromChandef[band])
      this._movedFromChandef[band] = apChandef;
    // the failed attempt put the uplink on the ignore list, so the retry could pick the SSID on another band
    await execFile("sudo", [wpaCli, "-p", `${r.getRuntimeFolder()}/wpa_supplicant/${this.getWifiClientInterface()}`,
      "-i", this.getWifiClientInterface(), "bssid_ignore", "clear"]).catch(() => {});
    return true;
  }

  // whether the AP gets to freq, and to width if given, within 3 seconds of an accepted channel switch
  async _waitForAPFreq(apIntf, freq, width = null) {
    for (let i = 0; i < 15; i++) {
      await util.delay(200);
      const chandef = await this._getChandef(apIntf);
      if (chandef && chandef.freq === freq && (width === null || chandef.width === width))
        return true;
    }
    return false;
  }

  async processWpaSupplicantLog(line, config) {
    // Nov  5 14:57:37 localhost wpa_supplicant[1562300]: wlan0: SME: Trying to authenticate with 20:6d:31:fa:2a:91 (SSID='xxxxxxx' freq=5765 MHz)
    if (line.includes('SME: Trying to authenticate with')) {
      const match = line.match(/wpa_supplicant(\[[0-9]+\]): wlan0: SME: Trying to authenticate with ([0-9a-f:]+) \(SSID='([^']+)' freq=([0-9]+) MHz\)/);
      if (match) {
        const pid = match[1];
        const bssid = match[2];
        const ssid = match[3];
        const freq = Number(match[4]);
        this.onEvent(EVENT_WPA_AUTHENTICATING, {pid, ssid, freq, bssid});
      }
      return;
    }
    // Nov  5 00:38:47 localhost wpa_supplicant[3326147]: wlan0: CTRL-EVENT-CONNECTED - Connection to 20:6d:31:61:01:99 completed [id=0 id_str=]
    if (line.includes('CTRL-EVENT-CONNECTED - Connection to')) {
      const match = line.match(/wpa_supplicant(\[[0-9]+\]): wlan0: CTRL-EVENT-CONNECTED - Connection to ([0-9a-f:]+) completed \[id=([0-9]+) id_str=\]/);
      if (match) {
        const pid = match[1];
        const bssid = match[2];
        const id = match[3];
        this.onEvent(EVENT_WPA_CONNECTED, {pid, bssid, id});
      }
      return;
    }

    // Nov 11 09:00:06 localhost wpa_supplicant[1235280]: wlan0: CTRL-EVENT-SCAN-FAILED ret=-16 retry=1
    if (line.includes('CTRL-EVENT-SCAN-FAILED ret=-16')) {
      await this.setDFSScanState(true);
      await this.skipDFSCAC();
      return;
    }
  }

  async onEvent(event, data) {
    await lock.acquire(LOCK_AP_STATE_AUTOMATA, async () => {
      switch (event) {
        case EVENT_WPA_AUTHENTICATING: {
          // wpa supplicant pid is changed, maybe config is updated
          const {pid, bssid, ssid, freq} = data;
          const channel = util.freqToChannel(freq);
          if (!channel) {
            log.error(`${LOG_TAG_STA_AP} Failed to convert frequency ${freq} to channel`);
            return;
          }
          const band = freq >= 5000 ? BAND_5G : BAND_24G;
          if (pid !== this.apStateAutomata.wpaSupplicantPID) {
            log.info(`${LOG_TAG_STA_AP} wpa_supplicant pid changed, clearing attempted SSIDs cache`);
            this.apStateAutomata.bands[BAND_24G].attemptedSSIDs.clear();
            this.apStateAutomata.bands[BAND_5G].attemptedSSIDs.clear();
          }
          this.apStateAutomata.wpaSupplicantPID = pid;
          const stateAutomata = this.apStateAutomata.bands[band];
          switch (stateAutomata.state) {
            case STATE_AP_SILENCE: {
              const attempted = this._recordAttempt(stateAutomata, ssid);
              if (attempted.extendedFor !== stateAutomata.silenceStartTs) {
                // extend silence period once per silence period for each SSID authentication attempt
                log.info(`${LOG_TAG_STA_AP} Extending silence period on band ${band} by 45 seconds for SSID ${ssid} authentication attempt`);
                stateAutomata.silenceEndTs = Date.now() + 45000;
                attempted.extendedFor = stateAutomata.silenceStartTs;
              }
              break;
            }
            case STATE_NORMAL: {
              const pl = require('../../plugins/plugin_loader.js');
              const hostapds = pl.getPluginInstances("hostapd");
              if (_.isEmpty(hostapds)) {
                return;
              }
              const attempted = stateAutomata.attemptedSSIDs.get(`${ssid}`);
              // an attempt only clears on a connection, an uplink that comes back, e.g. on another channel, needs the AP held off
              // for it again after the backoff
              if (attempted && Date.now() - attempted.ts < this._attemptBackoff(attempted.count)) {
                log.info(`${LOG_TAG_STA_AP} SSID ${ssid} has been attempted on band ${band} before, skip it to avoid consecutive failed attempts`);
                return;
              }
              log.info(`${LOG_TAG_STA_AP} New authentication attempt for SSID ${ssid} on band ${band} with channel ${channel}, checking if AP is configured on the same channel`);
              // the AP may already run on another channel than configured, e.g. after a channel switch
              const apIntf = await this._getPrimaryAPInterface(band);
              const apChandef = apIntf && await this._getChandef(apIntf);
              if (apChandef) {
                if (apChandef.channel === channel) {
                  log.info(`${LOG_TAG_STA_AP} AP band ${band} is already on channel ${channel}, same as SSID ${ssid}`);
                  return;
                }
                // moving the AP keeps its clients connected, unlike stopping it for a silence period
                const switched = await this._withSTAPaused(() => this._switchAPChannel(band, apIntf, freq, apChandef)).catch((err) => {
                  log.error(`${LOG_TAG_STA_AP} Failed to switch AP channel on band ${band}`, err.message);
                  return false;
                });
                if (switched) {
                  log.info(`${LOG_TAG_STA_AP} AP band ${band} switched to channel ${channel} for SSID ${ssid}`);
                  // a failing uplink would otherwise move the AP on every retry
                  this._recordAttempt(stateAutomata, ssid);
                  return;
                }
                if (switched === null)
                  return;
                log.info(`${LOG_TAG_STA_AP} AP band ${band} cannot switch to channel ${channel}, entering silence period`);
                this._enterSilence(band, apChandef);
                this._recordAttempt(stateAutomata, ssid);
                break;
              }
              for (const key of Object.keys(hostapds)) {
                const hostapd = hostapds[key];
                const parameters = _.get(hostapd, 'networkConfig.params', {});
                if (parameters.channel === channel) {
                  log.info(`${LOG_TAG_STA_AP} AP band ${band} is already configured on channel ${channel}, same as SSID ${ssid}`);
                  return;
                }
              }
              log.info(`${LOG_TAG_STA_AP} AP band ${band} is not configured on the same channel ${channel} as SSID ${ssid}, entering silence period`);
              this._enterSilence(band);
              this._recordAttempt(stateAutomata, ssid);
              break;
            }
          }
          break;
        }
        case EVENT_WPA_CONNECTED: {
          const {pid, bssid, id} = data;
          log.info(`${LOG_TAG_STA_AP} WPA connection established, clearing attempted SSIDs cache`);
          // another saved uplink joined first leaves the hold to its timeout
          if (this._uplinkPin)
            this._releaseUplinkPinJoined(this._uplinkPin, id).catch((err) => {
              log.warn(`${LOG_TAG_STA_AP} Failed to release the hold of uplink ${this._uplinkPin && this._uplinkPin.ssid}`, err.message);
            });
          this.apStateAutomata.bands[BAND_24G].attemptedSSIDs.clear();
          this.apStateAutomata.bands[BAND_5G].attemptedSSIDs.clear();
          this.apStateAutomata.wpaSupplicantPID = pid;

          for (const band of [BAND_24G, BAND_5G]) {
            const stateAutomata = this.apStateAutomata.bands[band];
            if (stateAutomata.state === STATE_AP_SILENCE) {
              log.info(`${LOG_TAG_STA_AP} WPA connection established, silence period on band ${band} will end in 5 seconds`);
              stateAutomata.silenceEndTs = Date.now() + 5000;
            }
          }
          // outside of this event, as it takes the locks and waits for the AP
          setTimeout(() => {
            this._followSTAChannel().catch((err) => {
              log.error(`${LOG_TAG_STA_AP} Failed to align AP with the STA channel`, err.message);
            });
          }, 0);
          break;
        }
      }
    }).catch((err) => {
      log.error(`${LOG_TAG_STA_AP} Failed to process AP state automata event`, err.message);
    });
  }

  async checkAPStateAutomata() {
    await lock.acquire(LOCK_AP_STATE_AUTOMATA, async () => {
      const ncm = require('../../core/network_config_mgr.js');
      for (const band of [BAND_24G, BAND_5G]) {
        const stateAutomata = this.apStateAutomata.bands[band];
        if (stateAutomata.state === STATE_AP_SILENCE) {
          if (Date.now() >= stateAutomata.silenceEndTs) {
            stateAutomata.state = STATE_NORMAL;
            let needReapplyConfig = true;
            const pl = require('../../plugins/plugin_loader.js');
            const wlanIntf = pl.getPluginInstance("interface", this.getWifiClientInterface());
            if (!wlanIntf) {
              this.resumeAP(band);
              continue;
            }
            const hostapds = pl.getPluginInstances("hostapd");
            if (_.isEmpty(hostapds)) {
              this.resumeAP(band);
              continue;
            }
            const {freq} = await wlanIntf.getWpaStatus();
            const channel = freq && util.freqToChannel(freq) || null;
            const staBand = channel && (channel >= 1 && channel <= 14 ? BAND_24G : BAND_5G) || null;
            if (!channel || staBand !== band) {
              // restore original config on AP interfaces, so need to reapply current config
              log.info(`${LOG_TAG_STA_AP} Silence period on band ${band} ended, sta is not connected on this band, need to reapply current config and resume AP`);
              needReapplyConfig = true;
            } else {
              for (const key of Object.keys(hostapds)) {
                const hostapd = hostapds[key];
                const parameters = _.get(hostapd, 'networkConfig.params', {});
                const hostapd_band = parameters.hw_mode === "g" ? BAND_24G : BAND_5G;
                if (hostapd_band !== band) {
                  continue;
                } else {
                  if (parameters.channel === channel) {
                    log.info(`${LOG_TAG_STA_AP} Silence period on band ${band} ended, AP configured channel is same as STA's channel ${channel}, resumeing AP`);
                    needReapplyConfig = false;
                  } else {
                    log.info(`${LOG_TAG_STA_AP} Silence period on band ${band} ended, AP configured channel ${parameters.channel} is not same as STA's channel ${channel}, need to reapply current config and resume AP`);
                    needReapplyConfig = true;
                  }
                  break;
                }
              }
            }
            if (needReapplyConfig) {
              await ncm.acquireConfigRWLock(async () => {
                const currentConfig = await ncm.getActiveConfig();
                if (!currentConfig)
                  return;
                // only the AP channel follows the STA here, a full reapply would also rebuild unrelated plugins and LAN DNS
                const applied = await this._applyHostapdConfig(currentConfig).catch((err) => {
                  log.error(`${LOG_TAG_STA_AP} Failed to apply hostapd config`, err.message);
                  return false;
                });
                if (applied)
                  return;
                await ncm.tryApplyConfig(currentConfig).catch((err) => {
                  log.error(`${LOG_TAG_STA_AP} Failed to reapply current config`, err.message);
                });
              });
            }
            this.resumeAP(band);
          }
        }
      }
    }).catch((err) => {
      log.error(`${LOG_TAG_STA_AP} Failed to check AP state automata`, err.message);
    });
  }

  // applies only the hostapd part of the converted config, false if the set of hostapd instances changed or applying failed,
  // so that a full reapply is needed
  async _applyHostapdConfig(config) {
    const ncm = require('../../core/network_config_mgr.js');
    const pl = require('../../plugins/plugin_loader.js');
    const converted = await ncm.convertIntegratedAPConfig(config);
    const newConfigs = (converted && converted.hostapd) || {};
    if (!_.isEqual(Object.keys(newConfigs).sort(), Object.keys(pl.getPluginInstances("hostapd") || {}).sort()))
      return false;
    const errors = await pl.reapplyInstances("hostapd", newConfigs);
    return errors !== null && _.isEmpty(errors);
  }

  needResetLinkBeforeSwitchWifi() {
    return false;
  }

  async setDFSScanState(state) {
    const phyName = await this._get80211PhyName();
    if (!phyName) {
      return;
    }
    const value = state ? 1 : 0;
    log.info(`Set DFS scan state to ${value} on phy ${phyName}`);
    await exec(`echo ${value} | sudo tee /sys/kernel/debug/ieee80211/${phyName}/scan_dfs_relax`).catch((err) => {
      log.error(`Failed to set DFS scan state to ${value} on phy ${phyName}`, err.message);
    });
  }

  async skipDFSCAC() {
    const phyName = await this._get80211PhyName();
    if (!phyName) {
      return;
    }
    log.info(`Skip DFS CAC on phy ${phyName}`);
    await exec(`echo 1 | sudo tee /sys/kernel/debug/ieee80211/${phyName}/dfs_skip_cac`).catch((err) => {
      log.error(`Failed to skip DFS CAC on phy ${phyName}`, err.message);
    });
  }

  // the uplink AP already operates on the channels the STA is associated on, so a CAC confined to
  // them is skipped rather than keeping the 5G AP down for a minute
  async skipCACWithinSTAChannel(apIntf, attempts = 10) {
    for (let i = 0; i < attempts; i++) {
      await util.delay(1000);
      const state = await execFile("sudo", ["hostapd_cli", "-p", `${r.getRuntimeFolder()}/hostapd`, "-i", apIntf, "status"])
        .then(result => (result.stdout.match(/^state=(\S+)/m) || [])[1]).catch(() => null);
      if (state === "ENABLED")
        return;
      // hostapd may still be starting up
      if (state !== "DFS")
        continue;
      const apRange = await this._getOperatingFreqRange(apIntf);
      const staRange = await this._getOperatingFreqRange(this.getWifiClientInterface());
      if (!apRange || !staRange || apRange[0] < staRange[0] || apRange[1] > staRange[1]) {
        log.info(`CAC on ${apIntf} ${JSON.stringify(apRange)} is not within the STA channel ${JSON.stringify(staRange)}, keep it`);
        return;
      }
      log.info(`CAC on ${apIntf} ${JSON.stringify(apRange)} is within the STA channel ${JSON.stringify(staRange)}, skip it`);
      await this.skipDFSCAC();
      return;
    }
  }

  // [low, high] edge frequencies in MHz, null if the interface is not on a channel or not on a single segment
  async _getOperatingFreqRange(intf) {
    const output = await execFile("iw", ["dev", intf, "info"]).then(result => result.stdout).catch(() => "");
    const match = output.match(/width: (\d+) MHz[^,]*, center1: (\d+) MHz/);
    if (!match)
      return null;
    const width = Number(match[1]);
    const center = Number(match[2]);
    return [center - width / 2, center + width / 2];
  }

  async prepareSwitchWifi() {
    await this.setDFSScanState(true);
    await this.skipDFSCAC();
    for (const band of [BAND_24G, BAND_5G]) {
      this.apStateAutomata.bands[band].attemptedSSIDs.clear();
    }
  }

  async prepareSelectWifi(intf, ssid, bssid, networkId, freq) {
    // the frequencies the network is limited to, the AP is prepared only for a BSS the STA may join
    let scanFreq = null;
    if (networkId !== undefined && networkId !== null)
      scanFreq = await execFile("sudo", [await this.getWpaCliBinPath(), "-p", `${r.getRuntimeFolder()}/wpa_supplicant/${intf}`, "-i", intf,
        "get_network", String(networkId), "scan_freq"]).then(res => res.stdout.trim()).catch(() => null);
    // the BSS the AP was held off for, this call's own: a config apply may prepare the AP for another uplink meanwhile
    const silenced = {};
    const disconnected = await this._switchAPChannelForUplink(ssid, bssid, {}, scanFreq, silenced, freq).catch((err) => {
      log.error(`${LOG_TAG_STA_AP} Failed to switch AP channel for uplink ${ssid}`, err.message);
      return false;
    });
    if (!bssid && silenced.bss && networkId !== undefined && networkId !== null)
      await this._pinRunningUplink(intf, ssid, String(networkId), silenced.bss).catch((err) => {
        log.warn(`${LOG_TAG_STA_AP} Skip holding uplink ${ssid} to its 5G BSS`, err.message);
      });
    return disconnected;
  }

  async releaseSwitchHold(intf) {
    await this._waitUplinkPinReleased();
  }

  // a release still rewriting the config file would overwrite a hold written after it
  async _waitUplinkPinReleased() {
    await this._releaseUplinkPin();
    await this._uplinkPinRelease;
    await Promise.resolve(this._uplinkPinFileWrite).catch(() => {});
  }

  // the switch selects a network wpa_supplicant already runs, saved or added for the switch, so it is held to the BSS at
  // runtime, released like a held first join
  async _pinRunningUplink(intf, ssid, id, bss) {
    // a config apply may hold a first join meanwhile, one hold is set up at a time
    return lock.acquire(LOCK_UPLINK_PIN, () => this._pinRunningUplinkLocked(intf, ssid, id, bss));
  }

  async _pinRunningUplinkLocked(intf, ssid, id, bss) {
    await this._waitUplinkPinReleased();
    const wpaCli = ["sudo", await this.getWpaCliBinPath(), "-p", `${r.getRuntimeFolder()}/wpa_supplicant/${intf}`, "-i", intf];
    const get = (key) => execFile(wpaCli[0], [...wpaCli.slice(1), "get_network", id, key]).then(res => res.stdout.trim()).catch(() => "");
    // a network already held to a BSS or channels is left as it is
    if (/^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/i.test(await get("bssid")) || /^[0-9]/.test(await get("scan_freq")))
      return;
    // registered first, so a failure half way is released like the hold itself
    this._uplinkPin = {intf, id, ssid, bssid: bss.bssid.toLowerCase(), timer: setTimeout(() => this._releaseUplinkPin(true), UPLINK_PIN_TIMEOUT)};
    const set = async (key, value) => {
      const args = ["set_network", id, key, value];
      const result = await execFile(wpaCli[0], [...wpaCli.slice(1), ...args]);
      try {
        util.expectWpaCliOK(result, args);
      } catch (err) {
        throw new Error(`set_network ${id} ${key}: ${err.message}`);
      }
    };
    try {
      await set("bssid", bss.bssid.toLowerCase());
      await set("scan_freq", String(bss.freq));
    } catch (err) {
      await this._releaseUplinkPin();
      throw err;
    }
    log.info(`${LOG_TAG_STA_AP} Holding the switch to uplink ${ssid} to its 5G BSS ${bss.bssid} at ${bss.freq}`);
  }

  // a network the config adds or changes is the uplink the app switches to, wpa_supplicant may join it before the switch request arrives
  async prepareWpaSupplicantStart(intf, changedNetworks) {
    if (intf !== this.getWifiClientInterface())
      return;
    // a retry after a failed switch would move the AP while the restarted STA joins an uplink, its connection moves the AP back instead
    this._restoreRetryGen++;
    const network = _.last(changedNetworks || []);
    if (!network || !network.ssid)
      return;
    // a new uplink is a new attempt, as a switch is: one a failed switch tried is not held off from moving the AP again
    for (const band of [BAND_24G, BAND_5G])
      this.apStateAutomata.bands[band].attemptedSSIDs.clear();
    // a silence period ending may hold the AP state lock while it waits for this config apply
    await this._switchAPChannelForUplink(network.ssid, network.bssid, {timeout: 3000}, network.scan_freq).catch((err) => {
      log.warn(`${LOG_TAG_STA_AP} Skip preparing the AP for uplink ${network.ssid}`, err.message);
    });
    await this._pinUplinkBSS(intf, network).catch((err) => {
      log.warn(`${LOG_TAG_STA_AP} Skip pinning the 5G BSS of uplink ${network.ssid}`, err.message);
    });
  }

  // wpa_supplicant may join the 2.4G BSS of an uplink, and it first scans every channel. Its first join of a new uplink is held
  // to the 5G BSS the app's scan found, scanning only its channel, in the config file it starts with. The hold is released
  // once connected, or after UPLINK_PIN_TIMEOUT for any BSS of the uplink to be joined
  async _pinUplinkBSS(intf, network) {
    // a switch may hold its uplink meanwhile, one hold is set up at a time
    return lock.acquire(LOCK_UPLINK_PIN, () => this._pinUplinkBSSLocked(intf, network));
  }

  async _pinUplinkBSSLocked(intf, network) {
    await this._waitUplinkPinReleased();
    // a network the config already holds to a BSS or channels is left as it is
    if (network.bssid || network.scan_freq)
      return;
    const bsses = await this._getUplinkBSSes(network.ssid, null, UPLINK_PIN_SCAN_MAX_AGE);
    // an uplink on several 5G channels is left to the silence period
    if (_.uniq(bsses.filter(bss => bss.freq >= 5000).map(bss => bss.freq)).length > 1)
      return;
    const bss = this._pickUplinkBSS(bsses);
    if (!bss || bss.freq < 5000)
      return;
    // a running AP not switched to its channel, e.g. a DFS channel needing a CAC, would be paused when the STA authenticates there
    const apIntf = await this._getPrimaryAPInterface(BAND_5G);
    const ap = apIntf && await this._getChandef(apIntf);
    if (ap && ap.freq !== bss.freq)
      return;
    // the file has one block for each network in their order, wpa_supplicant lists them in that order once it read it
    const pl = require('../../plugins/plugin_loader.js');
    const wlanIntf = pl.getPluginInstance("interface", intf);
    const networks = _.get(wlanIntf, "networkConfig.wpaSupplicant.networks") || [];
    const index = networks.findIndex(n => _.isEqual(n, network));
    if (index === -1)
      return;
    const confPath = `${r.getUserConfigFolder()}/wpa_supplicant/${intf}.conf`;
    const lines = (await fsp.readFile(confPath, {encoding: 'utf8'})).split("\n");
    const blockIdx = lines.reduce((found, line, i) => line === "network={" ? found.concat(i) : found, [])[index];
    const ssidLine = `\tssid=${await util.generateWpaSupplicantConfig("ssid", {ssid: network.ssid})}`;
    const ssidIdx = blockIdx === undefined ? -1 : lines.indexOf(ssidLine, blockIdx);
    if (ssidIdx === -1 || lines.slice(blockIdx, ssidIdx).includes("}"))
      return;
    lines.splice(ssidIdx + 1, 0, `\tbssid=${bss.bssid.toLowerCase()}`, `\tscan_freq=${bss.freq}`);
    await fsp.writeFile(confPath, lines.join("\n"), {encoding: 'utf8'});
    log.info(`${LOG_TAG_STA_AP} Holding the first join of uplink ${network.ssid} to its 5G BSS ${bss.bssid} at ${bss.freq}`);
    // its id is only known once wpa_supplicant has read the file, it gives new ids on every read
    const pin = {intf, index, ssid: network.ssid, bssid: bss.bssid.toLowerCase(), timer: setTimeout(() => this._releaseUplinkPin(true), UPLINK_PIN_TIMEOUT)};
    this._uplinkPin = pin;
    this._dropPinFromFile(pin).catch((err) => {
      log.warn(`${LOG_TAG_STA_AP} Failed to drop the hold of uplink ${network.ssid} from the config file`, err.message);
    });
  }

  // once wpa_supplicant has read the hold, the config file goes back to the plain config, so that a wpa_supplicant started by
  // any version, e.g. after a rollback within the hold, does not keep it. The hold stays in the running wpa_supplicant only
  async _dropPinFromFile(pin) {
    const wpaCli = [await this.getWpaCliBinPath(), "-p", `${r.getRuntimeFolder()}/wpa_supplicant/${pin.intf}`, "-i", pin.intf];
    for (let i = 0; i < 20 && this._uplinkPin === pin; i++) {
      await util.delay(500);
      const id = await this._getUplinkPinId(pin);
      if (id === undefined)
        continue;
      const bssid = await execFile("sudo", [...wpaCli, "get_network", id, "bssid"]).then(res => res.stdout.trim()).catch(() => "");
      if (bssid.toLowerCase() !== pin.bssid)
        continue;
      // read with the hold, the id stays until wpa_supplicant reads the file again
      pin.id = id;
      const pl = require('../../plugins/plugin_loader.js');
      const wlanIntf = pl.getPluginInstance("interface", pin.intf);
      // the release rewrites the file itself. Set in the same tick as the check, so the next hold waits for this write
      if (this._uplinkPin === pin && wlanIntf && wlanIntf.networkConfig && wlanIntf.networkConfig.wpaSupplicant) {
        this._uplinkPinFileWrite = wlanIntf.writeConfigFile();
        await this._uplinkPinFileWrite;
      }
      return;
    }
  }

  // a hold whose release timer died with a restart of firerouter stays in the config file and in the running wpa_supplicant.
  // Once, after the config applied at start, the file is written again and a network the config does not hold gets released,
  // under the apply lock so that a config apply holding a new uplink is not undone
  async _clearStaleUplinkHold() {
    const pl = require('../../plugins/plugin_loader.js');
    if (this._staleHoldChecked || !pl.getLastAppliedTimestamp())
      return;
    this._staleHoldChecked = true;
    await pl.acquireApplyLock(async () => {
      if (this._uplinkPin)
        return;
      const intf = this.getWifiClientInterface();
      const wlanIntf = pl.getPluginInstance("interface", intf);
      const networks = _.get(wlanIntf, "networkConfig.wpaSupplicant.networks");
      if (!_.isArray(networks))
        return;
      await wlanIntf.writeConfigFile();
      const wpaCli = [await this.getWpaCliBinPath(), "-p", `${r.getRuntimeFolder()}/wpa_supplicant/${intf}`, "-i", intf];
      // the running networks are those of the config in its order, unless e.g. a switch added one at runtime
      const ids = await this._getWpaNetworkIds(intf);
      if (ids.length !== networks.length) {
        log.info(`${LOG_TAG_STA_AP} wpa_supplicant runs ${ids.length} network(s) on ${intf} for ${networks.length} in the config, skip releasing stale holds`);
        return;
      }
      for (let i = 0; i < networks.length; i++) {
        const id = ids[i];
        const get = (key) => execFile("sudo", [...wpaCli, "get_network", id, key]).then(res => res.stdout.trim()).catch(() => "");
        if (!networks[i].bssid && /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/i.test(await get("bssid"))) {
          log.info(`${LOG_TAG_STA_AP} Releasing a stale BSSID hold of network ${id} on ${intf}`);
          await execFile("sudo", [...wpaCli, "set_network", id, "bssid", "any"]).catch(() => {});
        }
        if (!networks[i].scan_freq && /^[0-9]/.test(await get("scan_freq"))) {
          log.info(`${LOG_TAG_STA_AP} Releasing a stale scan_freq hold of network ${id} on ${intf}`);
          await execFile("sudo", [...wpaCli, "set_network", id, "scan_freq", "0"]).catch(() => {});
        }
      }
    });
  }

  // ids of the running networks in their order
  async _getWpaNetworkIds(intf) {
    const output = await execFile("sudo", [await this.getWpaCliBinPath(), "-p", `${r.getRuntimeFolder()}/wpa_supplicant/${intf}`, "-i", intf,
      "list_networks"]).then(res => res.stdout).catch(() => "");
    return parseListNetworks(output).map(n => n.id);
  }

  // a hold set at runtime has the id, a hold of the first join has the position of the network in the file
  async _getUplinkPinId(pin) {
    if (pin.id !== undefined)
      return String(pin.id);
    return (await this._getWpaNetworkIds(pin.intf))[pin.index];
  }

  // released once its own network is joined
  async _releaseUplinkPinJoined(pin, id) {
    if (this._uplinkPin === pin && await this._getUplinkPinId(pin) === String(id) && this._uplinkPin === pin)
      await this._releaseUplinkPin();
  }

  // reconnect: the hold timed out, the STA tries any BSS of the uplink if it is not connected yet. Resolves once released
  _releaseUplinkPin(reconnect = false) {
    const pin = this._uplinkPin;
    if (!pin)
      return Promise.resolve();
    delete this._uplinkPin;
    clearTimeout(pin.timer);
    this._uplinkPinRelease = (async () => {
      const wpaCli = ["sudo", await this.getWpaCliBinPath(), "-p", `${r.getRuntimeFolder()}/wpa_supplicant/${pin.intf}`, "-i", pin.intf];
      // a wpa_supplicant restarted meanwhile, e.g. by a config rollback, may have given the id to another network, left as it is
      const id = await this._getUplinkPinId(pin);
      const ssid = id === undefined ? null
        : await execFile(wpaCli[0], [...wpaCli.slice(1), "get_network", id, "ssid"]).then(res => res.stdout.trim()).catch(() => null);
      const held = isGetNetworkSsid(ssid, pin.ssid);
      if (held) {
        await execFile(wpaCli[0], [...wpaCli.slice(1), "set_network", id, "bssid", "any"]).catch(() => {});
        await execFile(wpaCli[0], [...wpaCli.slice(1), "set_network", id, "scan_freq", "0"]).catch(() => {});
      } else {
        log.info(`${LOG_TAG_STA_AP} Network ${id} on ${pin.intf} is no longer uplink ${pin.ssid}, leaving it as it is`);
      }
      // a restart of wpa_supplicant reads the config without the hold
      const pl = require('../../plugins/plugin_loader.js');
      const wlanIntf = pl.getPluginInstance("interface", pin.intf);
      if (wlanIntf && wlanIntf.networkConfig && wlanIntf.networkConfig.wpaSupplicant)
        await wlanIntf.writeConfigFile();
      // a network that is gone has no BSSes to try, a reassociate would end e.g. the disconnect a restoring switch holds
      const state = reconnect && held && await this._getWpaState(pin.intf);
      if (reconnect && held && state !== "COMPLETED") {
        log.info(`${LOG_TAG_STA_AP} Uplink ${pin.ssid} is not joined on its 5G BSS, trying any of its BSSes`);
        await execFile(wpaCli[0], [...wpaCli.slice(1), "reassociate"]).catch(() => {});
      } else {
        log.info(`${LOG_TAG_STA_AP} Released the 5G BSS hold of uplink ${pin.ssid}`);
      }
    })().catch((err) => {
      log.error(`${LOG_TAG_STA_AP} Failed to release the 5G BSS hold of uplink ${pin.ssid}`, err.message);
    });
    return this._uplinkPinRelease;
  }

  // the uplink's BSSes from the scan the app just did, or from what the STA has seen
  // maxAge: only a scan this recent, the STA's own results carry no age
  async _getUplinkBSSes(ssid, bssid, maxAge) {
    const ncm = require('../../core/network_config_mgr.js');
    const wanted = (bss) => bss.ssid === ssid && bss.freq && (!bssid || bss.bssid === bssid.toUpperCase());
    let bsses = (ncm.getRecentWlanScan(maxAge) || []).map(wlan => ({bssid: wlan.mac, freq: wlan.freq, signal: wlan.signal, ssid: wlan.ssid}));
    if (!bsses.some(wanted) && !maxAge) {
      const wlanIntf = this.getWifiClientInterface();
      const output = await execFile("sudo", [await this.getWpaCliBinPath(), "-p", `${r.getRuntimeFolder()}/wpa_supplicant/${wlanIntf}`, "-i", wlanIntf, "scan_results"])
        .then(result => result.stdout).catch(() => "");
      bsses = output.split("\n").slice(1).map(line => line.split("\t")).filter(fields => fields.length >= 5)
        .map(([mac, freq, signal, flags, name]) => ({bssid: mac.toUpperCase(), freq: Number(freq), signal: Number(signal), ssid: util.parseEscapedString(name)}));
    }
    // a BSSID the switch asks for, or the network is pinned to, is the one the STA will authenticate to
    return bsses.filter(wanted);
  }

  // frequencies of a scan_freq value, e.g. "5180 5200" from wpa_cli or [2412, 2432] from the config, null if it is not set.
  // wpa_cli replies FAIL for an unset one
  _parseScanFreq(value) {
    const text = value === undefined || value === null ? "" : _.flattenDeep([value]).join(" ").trim();
    if (!/^[0-9]/.test(text))
      return null;
    const freqs = text.split(/[\s,]+/).map(Number).filter(f => f > 0);
    return freqs.length ? freqs : null;
  }

  // 5G preferred while its signal is usable
  _pickUplinkBSS(bsses) {
    return _.maxBy(bsses.filter(bss => bss.freq >= 5000 && bss.signal >= -75), "signal") || _.maxBy(bsses, "signal") || null;
  }

  // move the AP to the uplink's channel before the STA tries it, so the first authentication is not rejected.
  // true if the current uplink had to be disconnected for it
  // scanFreq: the network's scan_freq, if any, the frequencies it is limited to. silenced.bss is set to the 5G BSS the 5G AP was
  // held off for, for the caller to hold the STA to it. bssFreq: where bssid was last seen, used when no scan has it
  async _switchAPChannelForUplink(ssid, bssid, lockOpts = {}, scanFreq = null, silenced = {}, bssFreq = null) {
    const freqs = this._parseScanFreq(scanFreq);
    const allowed = (bss) => !freqs || freqs.includes(bss.freq);
    let bsses = (await this._getUplinkBSSes(ssid, bssid)).filter(allowed);
    // not in a recent scan, so the AP is only moved, not stopped with the STA held
    if (!bsses.length && bssid && bssFreq)
      bsses = [{bssid: bssid.toUpperCase(), freq: Number(bssFreq), signal: 0, ssid}].filter(allowed);
    // after a failed attempt the STA moves on to a BSS on another channel, the AP cannot follow it with a channel switch
    const channels5G = _.uniq(bsses.filter(bss => bss.freq >= 5000).map(bss => bss.freq));
    if (channels5G.length > 1) {
      await lock.acquire(LOCK_AP_STATE_AUTOMATA, async () => {
        // a 5G AP that is configured but not running may be about to come back, e.g. at the end of a silence period
        if (!await this._getPrimaryAPInterface(BAND_5G))
          return;
        const stateAutomata = this.apStateAutomata.bands[BAND_5G];
        const channels = channels5G.map(freq => util.freqToChannel(freq)).join(",");
        if (stateAutomata.state === STATE_AP_SILENCE) {
          log.info(`${LOG_TAG_STA_AP} Uplink ${ssid} is on 5G channels ${channels}, keeping the silence period on band ${BAND_5G}`);
          stateAutomata.silenceEndTs = Math.max(stateAutomata.silenceEndTs || 0, Date.now() + 45000);
        } else {
          log.info(`${LOG_TAG_STA_AP} Uplink ${ssid} is on 5G channels ${channels}, entering silence period on band ${BAND_5G}`);
          const apIntf = await this._getPrimaryAPInterface(BAND_5G);
          this._enterSilence(BAND_5G, apIntf && await this._getChandef(apIntf));
        }
        // the scheduled stop waits for a running config apply, the STA tries the uplink right after this returns
        await execFile("sudo", ["systemctl", "stop", `firerouter_hostapd@band_${BAND_5G}`]).catch((err) => {});
      }, lockOpts);
      return false;
    }
    const bss = this._pickUplinkBSS(bsses);
    if (!bss) {
      log.info(`${LOG_TAG_STA_AP} No scan result for uplink ${ssid}, the AP channel follows on the first attempt`);
      return false;
    }
    const band = bss.freq >= 5000 ? BAND_5G : BAND_24G;
    // the AP is stopped and the STA held for a 5G BSS only if a recent scan still saw it, a departed one would cost the hold timeout.
    // Otherwise the first attempt decides as before the switch
    // a network limited by scan_freq is left to its first attempt: a hold would have to drop that limit
    const fresh = band === BAND_5G && !freqs && (await this._getUplinkBSSes(ssid, bssid, DFS_HOLD_SCAN_MAX_AGE)).some(b => b.bssid === bss.bssid);
    let disconnected = false;
    await lock.acquire(LOCK_AP_STATE_AUTOMATA, async () => {
      const stateAutomata = this.apStateAutomata.bands[band];
      // a switch within a silence period, e.g. right after another one to a DFS uplink, finds the 5G AP stopped already, the STA
      // is held to the 5G BSS all the same
      if (stateAutomata.state === STATE_AP_SILENCE && band === BAND_5G && fresh) {
        log.info(`${LOG_TAG_STA_AP} AP band ${band} is in a silence period, keeping it for uplink ${ssid} at ${bss.freq}`);
        stateAutomata.silenceEndTs = Math.max(stateAutomata.silenceEndTs || 0, Date.now() + 45000);
        silenced.bss = bss;
        return;
      }
      if (stateAutomata.state !== STATE_NORMAL)
        return;
      const apIntf = await this._getPrimaryAPInterface(band);
      const apChandef = apIntf && await this._getChandef(apIntf);
      // a configured 5G AP that is not running, e.g. while its deferred restart waits, would come back on its own channel during the
      // join: it is held off and the STA held to the 5G BSS, the AP then comes back on the STA's channel
      if (apIntf && !apChandef && band === BAND_5G && fresh) {
        log.info(`${LOG_TAG_STA_AP} AP band ${band} is not running, entering silence period for uplink ${ssid} at ${bss.freq}`);
        this._enterSilence(BAND_5G, null);
        await execFile("sudo", ["systemctl", "stop", `firerouter_hostapd@band_${BAND_5G}`]).catch((err) => {});
        silenced.bss = bss;
        return;
      }
      if (!apChandef || apChandef.freq === bss.freq)
        return;
      // the old uplink holds the radio on its channel, the switch below would stop the AP
      const wlanIntf = this.getWifiClientInterface();
      const onBand = (chandef) => chandef && (chandef.freq >= 5000) === (band === BAND_5G);
      if (onBand(await this._getChandef(wlanIntf))) {
        await execFile("sudo", [await this.getWpaCliBinPath(), "-p", `${r.getRuntimeFolder()}/wpa_supplicant/${wlanIntf}`, "-i", wlanIntf, "disconnect"]).catch(() => {});
        disconnected = true;
        for (let i = 0; i < 10 && onBand(await this._getChandef(wlanIntf)); i++)
          await util.delay(100);
      }
      const switched = await this._switchAPChannel(band, apIntf, bss.freq, apChandef);
      log.info(`${LOG_TAG_STA_AP} AP band ${band} ${switched ? "switched" : "not switched"} to ${bss.freq} ahead of uplink ${ssid}`);
      // the uplink's other BSSes on the band would otherwise move the AP again on their attempts
      if (switched)
        this._recordAttempt(stateAutomata, ssid);
      // the uplink's 5G is preferred over keeping the 5G AP up: tried as is, the STA's first attempt is rejected and it joins
      // the uplink's 2.4G, while the AP stops anyway. The AP is stopped now, the STA is held to the 5G BSS, and the AP comes
      // back on the STA's channel, its CAC skipped there
      if (switched === false && band === BAND_5G && fresh) {
        log.info(`${LOG_TAG_STA_AP} AP band ${band} cannot follow uplink ${ssid} to ${bss.freq}, entering silence period for it`);
        this._enterSilence(BAND_5G, apChandef);
        await execFile("sudo", ["systemctl", "stop", `firerouter_hostapd@band_${BAND_5G}`]).catch((err) => {});
        silenced.bss = bss;
      }
    }, lockOpts);
    return disconnected;
  }

  getWpaSupplicantDefaultConfig() {
    return [
      "scan_res_valid_for_connect=10",
      "bss_max_count=400"
    ];
  }

  getWpaCliScanResultCommand() {
    return 'all_bss';
  }

  isWDSSupported() {
    return true;
  }

  async setWifiDynamicDebug() {
    await exec(`echo -n 'module mac80211 -p' | sudo tee /sys/kernel/debug/dynamic_debug/control`).catch((err) => { });
    await execFile("sudo", ["cp", "-f", `${r.getFireRouterHome()}/scripts/rsyslog.d/13-mt7996e.conf`, "/etc/rsyslog.d/"]).catch((err) => { });
    const pl = require('../../plugins/plugin_loader.js');
    pl.scheduleRestartRsyslog();
  }
}

module.exports = OrangePlatform;
