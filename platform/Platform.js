/*    Copyright 2016-2021 Firewalla Inc.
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

'use strict';

const log = require('../util/logger.js')(__filename);
const fs = require('fs');
const fsp = fs.promises
const r = require('../util/firerouter')
const { exec, execFile } = require('child-process-promise');
const pl = require('../plugins/plugin_loader.js');
const util = require('../util/util.js');
const sensorLoader = require('../sensors/sensor_loader.js');

// Unloading the pppoe module races the teardown of the session that was just stopped: five
// seconds of retries, which is far below the minute a PPPoE WAN may be down for across an upgrade.
const RMMOD_ATTEMPTS = 5;
const RMMOD_RETRY_INTERVAL = 1000;

const APSafeFreqs = [
  2412, 2417, 2422, 2427, 2432, 2437, 2442, 2447, 2452, 2457, 2462, // NO_IR: 2467, 2472,
  5180, 5200, 5220, 5240, 5745, 5765, 5785, 5805, 5825,
]

class Platform {
  getName() {
  }

  getType() {
  }

  async getLSBCodeName() {
    return await execFile("lsb_release", ["-cs"], {encoding: 'utf8'}).then(result=> result.stdout.trim()).catch((err)=>{
      log.error("failed to get codename from lsb_release:",err.message);
    });
  }

  async isUbuntu20() {
    return await this.getLSBCodeName() === 'focal';
  }

  async isUbuntu22() {
    return await this.getLSBCodeName() === 'jammy';
  }

  async isMiniupnpdUsingNft() {
    const cmd = "miniupnpd --version | grep -w nftables";
    const result = await exec(cmd, {encoding: 'utf8'}).then(() => true).catch(() => false);
    return result;
  }

  getMiniupnpdNftPath() {
    return null;
  }

  getDefaultNetworkJsonFile() {
    return `${__dirname}/../network/default_setup.json`;
  }

  async getWlanVendor() {
    return '';
  }

  getWifiClientInterface() {
    return null;
  }

  getWifiAPInterface() {
    return null;
  }

  getAPScanInterface() {
    return this.getWifiClientInterface();
  }

  getDefaultBaseIntf(intfName) {
    return null;
  }

  getDefaultWLanType(intfName) {
    return "managed";
  }

  getExclusiveWLANSibling(intfName) {
    return null;
  }

  shouldBringWLANInterfaceUp(wlanIntfPlugin) {
    return wlanIntfPlugin.networkConfig.enabled !== false;
  }

  async getWpaCliBinPath() {
    return null;
  }

  async getWpaPassphraseBinPath() {
    return null;
  }

  getBinaryPath() {
    return `${r.getFireRouterHome()}/platform/${this.getName()}/bin`;
  }

  getAwgBinPath() {
    return `${this.getBinaryPath()}/awg`;
  }

  async resolveAwgBinPath() {
  }

  getFilesPath() {
    return `${r.getFireRouterHome()}/platform/${this.getName()}/files`;
  }

  getNtpServiceName() {
    return "ntp";
  }

  async ledNormalVisibleStart() {
  }

  async ledNormalVisibleStop() {
  }

  async ledAllNetworkDown() {
  }

  async ledAnyNetworkUp() {
  }

  async kernelModuleLoaded(name) {
    return exec(`lsmod | fgrep -q ${name}`).then(()=>true).catch(()=>false);
  }

  async overrideKernelModule(koName,srcDir,dstDir) {
    const srcPath = `${srcDir}/${koName}.ko`;
    const dstPath = `${dstDir}/${koName}.ko`;
    const confPath = `${srcDir}/${koName}.conf`;
    let changed = false;
    try {
      await execFile("cmp", ["-s", srcPath, dstPath]);
    } catch (err) {
      try {
        // copy over <name>.conf (if any) and <name>.ko
        // NOTE: copy 2 files in same line to avoid harmless error from 1st command(NO .conf file)
        await exec(`sudo cp -f ${confPath} /etc/modprobe.d/; sudo cp -f ${srcPath} ${dstPath}`);
        // update kernel modules mapping
        await execFile("sudo", ["depmod", "-a"]);
        const koLoaded = await this.kernelModuleLoaded(koName)
        log.debug(`koLoaded is ${koLoaded}`);
        if (koLoaded) {
          // reload kernel module
          await exec(`sudo modprobe -r ${koName}; sudo modprobe ${koName}`);
        }
        changed = true;
      } catch(err) {
        log.error(`Failed to override kernel module ${koName}:`,err);
      }
    }
    return changed;
  }

  async reloadKernelModule(koName,srcDir,forceReload=false) {
    const srcPath = `${srcDir}/${koName}.conf`;
    const dstPath = `/etc/modprobe.d/${koName}.conf`;
    let koReloaded = false;
    let confChanged = false;
    try {
      await execFile("cmp", ["-s", srcPath, dstPath]);
      log.debug(`kernel module ${koName} reload - bypassed due to configuration already up-to-date in ${dstPath}`)
    } catch (err) {
      confChanged = true;
      // copy over .conf
      await execFile("sudo", ["cp", "-f", srcPath, dstPath]);
      log.info(`kernel module ${koName} reload - configuration updated in ${dstPath}`);
      // update kernel modules mapping
      await execFile("sudo", ["depmod", "-a"]);
      log.debug(`kernel module ${koName} reload - kernel modules mapping updated`);
    }
    if (confChanged || forceReload) try {
      const koLoaded = await this.kernelModuleLoaded(koName);
      log.debug(`kernel module ${koName} reload - kernel module previously loaded(${koLoaded})`);
      if (koLoaded || forceReload ) {
        // reload kernel module
        await exec(`sudo modprobe -r ${koName}; sudo modprobe ${koName}`);
        koReloaded = true;
      }
      log.info(`kernel module ${koName} reload - kernel module just reloaded(${koReloaded})`);
    } catch(err) {
      log.error(`Failed to reload kernel module ${koName}:`,err);
    }
    return koReloaded;
  }

  async overrideEthernetKernelModule() {
  }

  clearMacCache(iface) {

  }

  async setEthernetOffload(iface,feature,desc,onoff) {
    await execFile("sudo", ["ethtool", "-K", iface, feature, onoff]).catch( (err) => {
      log.error(`Failed to turn ${onoff} ${desc} in ${iface}`);
    });
  }

  async configEthernet() {
  }

  async resetEthernet() {
  }

  async overrideWLANKernelModule() {
  }

  async reloadWLANKernelModule() {
  }

  async installWLANTools() {
  }

  // Returns true if a WLAN kernel module reload was actually performed, so that
  // callers know a full reapply of WLAN interfaces is needed.
  async prepareWLANRegDomainChange(country) {
    return false;
  }

  async installKernelModule(module_name) {
    const koPath = await this.getKoPath(module_name);
    const koExists = await fsp.access(koPath, fs.constants.F_OK).then(() => true).catch((err) => false);
    // Prefer the local .ko when present; fall back to system module (e.g. after rollback).
    const target = koExists ? koPath : module_name;
    const load = () => koExists
      ? this.insmodKernelModule(module_name, koPath)
      : this.modprobeKernelModule(module_name);

    if (!(await this.isKernelModuleLoaded(module_name))) {
      await load();
      return;
    }

    const loadedSrcVersion = await this.getLoadedModuleSrcVersion(module_name);
    const targetSrcVersion = await this.getModuleSrcVersion(target);
    if (loadedSrcVersion === targetSrcVersion) return;

    log.info(`Reloading ${module_name}: srcversion changed (${loadedSrcVersion || '<empty>'} -> ${targetSrcVersion || '<empty>'})`);
    if (!(await this.rmmodKernelModule(module_name))) return;
    await load();
  }

  async modprobeKernelModule(module_name) {
    await execFile("sudo", ["modprobe", module_name]).catch((err) => {
      log.error(`Failed to modprobe ${module_name}`, err.message);
    });
  }

  async rmmodKernelModule(module_name) {
    return await execFile("sudo", ["rmmod", module_name]).then(() => true).catch((err) => {
      log.error(`Failed to unload ${module_name} before reload`, err.message);
      return false;
    });
  }

  async insmodKernelModule(module_name, koPath) {
    await execFile("sudo", ["insmod", koPath]).catch((err) => {
      log.error(`Failed to install ${module_name}.ko`, err.message);
    });
  }

  async isKernelModuleLoaded(module_name) {
    return await fsp.access(`/sys/module/${module_name}`, fs.constants.F_OK).then(() => true).catch(() => false);
  }

  async getLoadedModuleSrcVersion(module_name) {
    return await fsp.readFile(`/sys/module/${module_name}/srcversion`, {encoding: 'utf8'})
      .then((result) => result.trim())
      .catch(() => "");
  }

  async getModuleSrcVersion(moduleOrPath) {
    return this.getModuleInfoField(moduleOrPath, "srcversion");
  }

  // Reads a field from the .modinfo section ("key=value\0" entries) of a module file.
  // Unlike modinfo, this also works on files not named *.ko, e.g. <name>.ko.aarch64-none-linux-gnu-gcc
  async getModuleInfoField(moduleOrPath, field) {
    const koPath = moduleOrPath.includes('/')
      ? moduleOrPath
      : await execFile("modinfo", ["-n", moduleOrPath]).then((result) => result.stdout.trim()).catch(() => "");
    if (!koPath) return "";
    const content = await fsp.readFile(koPath).catch(() => null);
    if (!content) return "";
    const key = Buffer.from(`${field}=`);
    let start = content.indexOf(key);
    // a real entry starts right after the NUL that ends the previous one
    while (start > 0 && content[start - 1] !== 0)
      start = content.indexOf(key, start + 1);
    if (start < 0) return "";
    const end = content.indexOf(0, start + key.length);
    return content.toString('utf8', start + key.length, end < 0 ? content.length : end).trim();
  }

  async getKernelModulesPath() {
    const kernelRelease = await execFile("uname", ["-r"]).then(result => result.stdout.trim());
    return `${r.getFireRouterHome()}/platform/${this.getName()}/files/kernel_modules/${kernelRelease}`;
  }

  async getKoPath(module_name) {
    return `${await this.getKernelModulesPath()}/${module_name}.ko`;
  }

  // Verifies src sha256, copies src→dst if different, verifies dst after copy, and on
  // failure restores from file.restore (or removes dst if file.restore is '').
  // Returns true if at least one file was changed and all integrity checks passed.
  async _copyFilesWithIntegrity(fileList) {
    for (const file of fileList) {
      try {
        const expectedHash = (await fsp.readFile(`${file.src}.sha256`, 'utf8')).trim();
        const { stdout } = await execFile("sha256sum", [file.src]);
        const actualHash = stdout.split(/\s+/)[0];
        if (actualHash !== expectedHash) {
          log.error(`Source file ${file.src} failed integrity check`);
          return false;
        }
      } catch (err) {
        log.error(`Failed to verify source file ${file.src}:`, err);
        return false;
      }
    }
    const copiedFiles = [];
    for (const file of fileList) {
      try {
        await execFile("cmp", ["-s", file.src, file.dst]);
      } catch (err) {
        try {
          await execFile("sudo", ["cp", "-f", file.src, file.dst]);
          log.info(`Copied ${file.src} to ${file.dst}`);
          copiedFiles.push(file);
        } catch (copyErr) {
          log.error(`Failed to copy ${file.src}:`, copyErr);
          return false;
        }
      }
    }
    if (copiedFiles.length === 0) return false;
    let integrityOk = true;
    for (const file of copiedFiles) {
      try {
        const { stdout } = await execFile("sha256sum", [file.src, file.dst]);
        const hashes = stdout.trim().split('\n').map(l => l.split(/\s+/)[0]);
        if (hashes[0] !== hashes[1]) {
          log.error(`Integrity check failed for ${file.dst}`);
          integrityOk = false;
          break;
        }
      } catch (err) {
        log.error(`Failed to verify integrity of ${file.dst}:`, err);
        integrityOk = false;
        break;
      }
    }
    if (!integrityOk) {
      for (const file of copiedFiles) {
        if (file.restore) {
          await execFile("sudo", ["cp", "-f", file.restore, file.dst]).catch(err =>
            log.error(`Failed to restore ${file.dst}:`, err)
          );
        } else {
          await execFile("sudo", ["rm", "-f", file.dst]).catch(err =>
            log.error(`Failed to remove ${file.dst}:`, err)
          );
        }
      }
      return false;
    }
    return copiedFiles;
  }

  // Where this platform's own pppoe.ko ships, and the two paths it is installed to and restored
  // from. Null when the platform ships none, which is every platform whose kernel has the fix.
  async _pppoeKernelModulePaths() {
    const src = await this.getKoPath("pppoe");
    if (!await fsp.access(src, fs.constants.F_OK).then(() => true).catch(() => false))
      return null;
    const kernelRelease = await execFile("uname", ["-r"]).then(result => result.stdout.trim());
    const dst = `/lib/modules/${kernelRelease}/kernel/drivers/net/ppp/pppoe.ko`;
    return {src, dst, restore: `/media/root-ro${dst}`};
  }

  // Puts this platform's own pppoe.ko on disk, when one ships under files/kernel_modules/<release>.
  // Only the file: a module the kernel is already running is swapped by the interface apply, which
  // is the one place a PPPoE WAN can be redialled and have its routes put back by the same caller.
  async installPPPoEKernelModule() {
    const paths = await this._pppoeKernelModulePaths();
    if (!paths)
      return;
    const {src, dst, restore} = paths;
    // asked here rather than left to _copyFilesWithIntegrity, which answers "nothing to do" and
    // "the file was rejected" with the same false: a rejected source leaves dst as it was, and
    // the checks below would then be made against a module that was never installed
    const installed = await execFile("cmp", ["-s", src, dst]).then(() => true).catch(() => false);
    if (installed)
      return;
    if (!await this._copyFilesWithIntegrity([{src, dst, restore}])) {
      log.error(`Failed to install ${dst} from ${src}`);
      return;
    }
    await execFile("sudo", ["depmod", "-a"]).catch((err) => log.error(`Failed to depmod after updating ${dst}:`, err));
    log.info(`Updated ${dst} from ${src}`);
    if (!await this._isPPPoEKernelModuleLoaded())
      await this._preflightPPPoEKernelModule(dst, restore);
  }

  // A GNU build-id note is namesz=4 descsz=20 type=3 then "GNU\0" and the 20 byte id. The kernel
  // puts the loaded module's note in /sys/module/<m>/notes and the same note sits in the .ko, so
  // both sides identify without anything being recorded when the module is loaded. firewalla's
  // scripts/tls_module_id.sh identifies its own modules this way.
  async _gnuBuildId(path) {
    const NOTE_HEADER = Buffer.from("040000001400000003000000474e5500", "hex");
    const content = await fsp.readFile(path).catch(() => null);
    if (!content)
      return null;
    const at = content.indexOf(NOTE_HEADER);
    if (at < 0 || at + NOTE_HEADER.length + 20 > content.length)
      return null;
    return content.subarray(at + NOTE_HEADER.length, at + NOTE_HEADER.length + 20).toString("hex");
  }

  async _loadedPPPoEBuildId() {
    return this._gnuBuildId("/sys/module/pppoe/notes/.note.gnu.build-id");
  }

  async _isPPPoEKernelModuleLoaded() {
    return fsp.access("/sys/module/pppoe", fs.constants.F_OK).then(() => true).catch(() => false);
  }

  // Puts the image's own module back, for a shipped one the kernel will not take.
  async _restorePPPoEKernelModule(dst, restore) {
    return execFile("sudo", ["cp", "-f", restore, dst])
      .then(() => execFile("sudo", ["depmod", "-a"]))
      .catch((err) => log.error(`Failed to roll back pppoe kernel module:`, err));
  }

  // On a boot pppd is what loads the module, and a module it cannot load would show up as a WAN
  // that never comes up, with the next boot installing the same module again. So load it here and
  // unload it again, leaving the kernel as pppd expects to find it, and put the image's module
  // back when it will not load.
  async _preflightPPPoEKernelModule(dst, restore) {
    try {
      await execFile("sudo", ["modprobe", "pppoe"]);
    } catch (err) {
      log.error(`Shipped pppoe kernel module failed to load, rolling back to ${restore}:`, err);
      await this._restorePPPoEKernelModule(dst, restore);
      return;
    }
    await execFile("sudo", ["rmmod", "pppoe"]).catch((err) => log.error(`Failed to unload the pppoe kernel module after checking it:`, err));
  }

  // Swaps a running pppoe module for the one on disk, and only while nothing holds it. Called from
  // the PPPoE interface's own apply, where that interface's pppd has just been stopped by the
  // flush and is about to be started again: the redial is the one the apply was going to do, and
  // the same apply puts the interface's routes back afterwards.
  //
  // So this never stops a pppd itself. A session still holding the module - another PPPoE WAN that
  // this apply does not cover - leaves the module as it is, and the next apply or boot swaps it.
  // Driven by what the kernel is running rather than by what was just copied, so a swap that could
  // not happen is simply retried rather than waiting for a reboot.
  async reloadPPPoEKernelModuleIfIdle() {
    // Every config change applies the interface, but installPPPoEKernelModule() runs once per
    // process, so once this has reached an outcome nothing can change the module under it. Only a
    // swap that was prevented by a session holding the module is left to be retried.
    if (this._pppoeKernelModuleSettled)
      return;
    const paths = await this._pppoeKernelModulePaths();
    if (!paths) {
      this._pppoeKernelModuleSettled = true;
      return;
    }
    const {dst, restore} = paths;
    if (!await this._isPPPoEKernelModuleLoaded())
      return;  // pppd loads the module from dst itself, and the next apply sees what it loaded
    const loadedId = await this._loadedPPPoEBuildId();
    // the module on disk, not the one this platform ships: modprobe below loads dst, and an
    // install that was rejected leaves dst as it was, which is what the kernel already runs
    const onDiskId = await this._gnuBuildId(dst);
    if (!loadedId || !onDiskId) {
      // an id of a corrupt file could differ from the loaded module and buy a reload that then
      // fails to load anything, so leave a module that is working alone
      log.error(`Cannot identify the pppoe kernel module, not reloading it`);
      this._pppoeKernelModuleSettled = true;
      return;
    }
    if (loadedId === onDiskId) {
      this._pppoeKernelModuleSettled = true;
      return;  // the kernel is already running the module on disk
    }
    // The flush stopped this interface's pppd moments ago, but the session it held is torn down
    // asynchronously, so the first rmmod can still find the module busy. Retried rather than left
    // to the next apply: the upgrade this runs in is the one that has to end with the fixed module
    // loaded.
    let unloaded = false;
    for (let attempt = 0; attempt < RMMOD_ATTEMPTS && !unloaded; attempt++) {
      if (attempt > 0)
        await util.delay(RMMOD_RETRY_INTERVAL);
      unloaded = await execFile("sudo", ["rmmod", "pppoe"]).then(() => true).catch(() => false);
    }
    if (!unloaded) {
      // a PPPoE session this apply does not cover still holds it, and taking that WAN down here
      // would leave it without the routes only its own apply restores
      log.error(`pppoe kernel module is still in use, it is not reloaded until a later apply or boot`);
      return;
    }
    this._pppoeKernelModuleSettled = true;
    try {
      await execFile("sudo", ["modprobe", "pppoe"]);
      log.info(`Reloaded pppoe kernel module`);
    } catch (err) {
      // the kernel has no pppoe module left and the shipped one will not load, so put the image's
      // own module back: without it the PPPoE WANs never come up again, not even after a reboot
      log.error(`Shipped pppoe kernel module failed to load, rolling back to ${restore}:`, err);
      await this._restorePPPoEKernelModule(dst, restore);
      await execFile("sudo", ["modprobe", "pppoe"]).catch((modErr) => log.error(`Failed to load the rolled back pppoe kernel module:`, modErr));
    }
  }

  getModelName() {
    return "";
  }

  async getActiveMac(iface) {
    return fsp.readFile(`/sys/class/net/${iface}/address`, {encoding: 'utf8'})
      .then(result => result.trim().toUpperCase())
      .catch(() => "")
  }

  async setHardwareAddress(iface, hwAddr) {
    if(!util.isValidMacAddress(hwAddr)) {
      return; // by default don't reset back when hwAddr is undefined
    }

    log.info(`Setting ${iface} hwaddr to`, hwAddr);
    await execFile("sudo", ["ip", "link", "set", iface, "address", hwAddr]).catch((err) => {
      log.error(`Failed to set hardware address of ${iface} to ${hwAddr}`, err.message);
    });
  }

  async getPermanentMac(iface) {
    const permAddr = await exec(`sudo ethtool -P ${iface} | awk '{print $3}'`, {encoding: "utf8"}).then((result) => result.stdout.trim()).catch((err) => {
      log.error(`Failed to get permanent address of ${iface}`, err.message);
      return null;
    });

    if (util.isValidMacAddress(permAddr) && permAddr !== "00:00:00:00:00:00")
      return permAddr;
    return null;
  }

  async resetHardwareAddress(iface) {
    const permAddr = await this.getPermanentMac(iface);
    if (permAddr) {
      await execFile("sudo", ["ip", "link", "set", iface, "address", permAddr]).catch((err) => {
        log.error(`Failed to revert hardware address of ${iface} to ${permAddr}`, err.message);
      });
    }
  }

  async installMiniupnpd() {
    // nft-based miniupnpd will create separate table for its chains, need to use in-house miniupnpd to make it use existing chains in filter table
    if (!await this.isMiniupnpdUsingNft()) return;
    const srcPath = this.getMiniupnpdNftPath();
    if (!srcPath) {
      log.debug("miniupnpd nft path is not set on this platform, skipping miniupnpd update");
      return;
    }
    log.info(`Checking if miniupnpd binary needs update, srcPath: ${srcPath}`);
    // single bash call: source binary exists AND system has miniupnpd AND their sha256sums differ
    const needsUpdate = await exec(`test -f ${srcPath} && dst=$(which miniupnpd) && [ "$(sha256sum ${srcPath} | awk '{print $1}')" != "$(sha256sum "$dst" | awk '{print $1}')" ]`)
      .then(() => true).catch(() => false);
    if (needsUpdate) {
      log.info(`miniupnpd binary differs from in-house version, replacing ...`);
      await exec(`sudo cp -f --preserve=mode ${srcPath} $(which miniupnpd)`).catch((err) => {
        log.error(`Failed to update miniupnpd`, err.message);
      })
    }
  }

  async toggleEthernetLed(iface, flag) {

  }

  // interfaces whose driver rejects an MTU change while the link is up
  getIntfsDownForMTU() {
    return [];
  }

  async setMTU(iface, mtu) {
    const downIntfs = this.getIntfsDownForMTU();
    if (downIntfs.length === 0) {
      await this._setMTU(iface, mtu);
      return;
    }
    // a bond passes its MTU on to its slaves, so those slaves have to be down instead
    const slaves = await fsp.readFile(`/sys/class/net/${iface}/bonding/slaves`, {encoding: "utf8"})
      .then(content => content.trim().split(/\s+/).filter(Boolean)).catch((err) => null);
    const intfs = (slaves || [iface]).filter(intf => downIntfs.includes(intf));
    const ifplug = intfs.length > 0 && sensorLoader.getSensor("IfPlugSensor");
    try {
      for (const intf of intfs) {
        if (ifplug)
          await ifplug.stopMonitoringInterface(intf);
        await execFile("sudo", ["ip", "link", "set", intf, "down"]);
      }
      await this._setMTU(iface, mtu);
    } finally {
      for (const intf of intfs) {
        await execFile("sudo", ["ip", "link", "set", intf, "up"]).catch((err) => {
          log.error(`Failed to bring up ${intf} after setting MTU of ${iface}`, err.message);
        });
        if (ifplug)
          await ifplug.startMonitoringInterface(intf);
      }
    }
  }

  async _setMTU(iface, mtu) {
    await execFile("sudo", ["ip", "link", "set", iface, "mtu", String(mtu)]).catch((err) => {
      log.error(`Failed to set MTU of ${iface} to ${mtu}`, err.message);
    });
  }

  async createWLANInterface(wlanIntfPlugin) {
    const ifaceExists = await execFile("ip", ["link", "show", "dev", wlanIntfPlugin.name]).then(() => true).catch((err) => false);
    if (!ifaceExists) {
      const baseIntf = wlanIntfPlugin.getBaseIntf();
      if (baseIntf) {
        const baseIntfPlugin = pl.getPluginInstance("interface", baseIntf);
        if (baseIntfPlugin) {
          wlanIntfPlugin.subscribeChangeFrom(baseIntfPlugin);
          if (await baseIntfPlugin.isInterfacePresent() === false) {
            wlanIntfPlugin.log.warn(`Base interface ${baseIntf} is not present yet`);
            return false;
          }
        } else {
          wlanIntfPlugin.fatal(`Lower interface plugin not found ${baseIntf}`);
        }
        const type = wlanIntfPlugin.getWlanType();
        await execFile("sudo", ["iw", "dev", baseIntf, "interface", "add", wlanIntfPlugin.name, "type", type]);
      }
    } else {
      wlanIntfPlugin.log.warn(`Interface ${wlanIntfPlugin.name} already exists`);
    }
  }

  async removeWLANInterface(wlanIntfPlugin) {
    const baseIntf = wlanIntfPlugin.getBaseIntf();
    if (baseIntf) {
      const basePhy = await execFile("readlink", ["-f", `/sys/class/net/${baseIntf}/phy80211`], {encoding: "utf8"}).then(result => result.stdout.trim()).catch((err) => null);
      const myPhy = await execFile("readlink", ["-f", `/sys/class/net/${wlanIntfPlugin.name}/phy80211`], {encoding: "utf8"}).then(result => result.stdout.trim()).catch((err) => null);
      if (basePhy && myPhy && basePhy === myPhy)
        await execFile("sudo", ["iw", "dev", wlanIntfPlugin.name, "del"]).catch((err) => {});
      else
        wlanIntfPlugin.log.warn(`${wlanIntfPlugin.name} and ${baseIntf} are not pointing to the same wifi phy, interface ${wlanIntfPlugin.name} will not be deleted`);
    }
  }

  isWLANManagedByAPC() {
    return false;
  }

  // hostapd is restarted within the apply here, a platform that defers the restart says whether one is due
  isHostapdRestartPending() {
    return false;
  }

  // an AP held off while the box's own Wi-Fi uplink settles
  isAPPaused() {
    return false;
  }

  // the hostapd units the config needs running, one per enabled AP interface here
  getRequiredHostapdUnits() {
    const pl = require('../plugins/plugin_loader.js');
    return Object.values(pl.getPluginInstances("hostapd") || {})
      .filter(instance => instance.networkConfig && instance.networkConfig.enabled !== false)
      .map(instance => `firerouter_hostapd@${instance.name}`);
  }

  // whether installer-provisioned onboard-config.json drives the first network config
  isOnboardConfigSupported() {
    return false;
  }

  isHotplugSupported(intf) {
    return true;
  }

  isPDOSupported() {
    return false;
  }

  async loadPDOInfo() {
  }

  getEffectivePowerMode(pdoInfo, configuredPowerMode) {
  }

  getWpaSupplicantGlobalDefaultConfig() {
    return {
      bss_expiration_age: 630,
      bss_expiration_scan_count: 5,

      // sets freq_list globally limits the frequencies being scaned
      freq_list: APSafeFreqs,
      pmf: 1,
    }
  }

  getWpaSupplicantNetworkDefaultConfig() {
    return {
      // sets freq_list again on each network limits the frequencies being used for connection
      freq_list: APSafeFreqs,
    }
  }

  async enableHostapd(iface, parameters) {
    await fsp.writeFile(`${r.getUserConfigFolder()}/hostapd/${iface}.conf`, Object.keys(parameters).map(k => `${k}=${parameters[k]}`).join("\n"), {encoding: 'utf8'});
    await execFile("sudo", ["systemctl", "restart", `firerouter_hostapd@${iface}`]).catch((err) => {});
  }

  async disableHostapd(iface) {
    await execFile("sudo", ["systemctl", "stop", `firerouter_hostapd@${iface}`]).catch((err) => {});
    await fsp.unlink(`${r.getUserConfigFolder()}/hostapd/${iface}.conf`).catch((err) => {});
  }

  async processWpaSupplicantLog(line, config) {
    // Base implementation - can be overridden by platform-specific implementations
  }

  needResetLinkBeforeSwitchWifi() {
    return true;
  }

  async setDFSScanState(state) {

  }

  async skipDFSCAC() {

  }

  async prepareSwitchWifi() {

  }
  // called right before the STA selects the uplink, the network id it selects, true if it disconnected the current uplink
  async prepareSelectWifi(intf, ssid, bssid, networkId) {
    return false;
  }

  // called once a switch that started selecting the uplink is done, kept: it keeps the new uplink, otherwise it failed or
  // was a test only one and restored the previous setup
  async onSwitchWifiFinished(intf, kept) {
  }

  // called right before wpa_supplicant starts on a WLAN interface, with the networks its new config adds or changes
  async prepareWpaSupplicantStart(intf, changedNetworks) {
  }


  getWpaSupplicantDefaultConfig() {
    return [];
  }

  getWpaCliScanResultCommand() {
    return 'scan_result';
  }

  isWDSSupported() {
    return false;
  }

  async setWifiDynamicDebug() {
    return;
  }

  getSSHKeyTypes() {
    return ['dsa', 'ecdsa', 'ed25519', 'rsa'];
  }
}

module.exports = Platform;
