/*    Copyright 2021 Firewalla Inc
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

const Sensor = require('./sensor.js');
const fs = require('fs');
const ncm = require('../core/network_config_mgr.js');
const txn = require('../core/config_transaction.js');
const platform = require('../platform/PlatformLoader.js').getPlatform();
const pl = require('../plugins/plugin_loader.js');
const Plugin = require('../plugins/plugin.js');
const r = require('../util/firerouter.js');
const util = require('../util/util.js');

class WlanConfUpdateSensor extends Sensor {
  async run() {
    const iface = platform.getWifiClientInterface();
    if (!iface)
      return;
    const filename = `/sys/class/net/${iface}`;
    fs.watchFile(filename, {interval: 2000}, async (curr, prev) => {
      if (curr.ino !== 0 && curr.ino !== prev.ino) {
        this.log.info(`${iface} appears, check and update network config if necessary ...`);
        await this.checkAndUpdateNetworkConfig(iface).catch((err) => {
          this.log.error(`Failed to check and update network config for ${iface}`, err.message);
        });
        await this.checkAndUpdateAPInterface(iface).catch((err) => {
          this.log.error(`Failed to check and update AP interface for ${iface}`, err.message);
        });
      }
    });
    // check initial state in 45 seconds
    setTimeout(async () => {
      const ifExists = await fs.promises.access(r.getInterfaceSysFSDirectory(iface), fs.constants.F_OK).then(() => true).catch((err) => false);
      if (ifExists) {
        this.log.info(`${iface} appears, check and update network config if necessary ...`);
        await this.checkAndUpdateNetworkConfig(iface).catch((err) => {
          this.log.error(`Failed to check and update network config for ${iface}`, err.message);
        });
        await this.checkAndUpdateAPInterface(iface).catch((err) => {
          this.log.error(`Failed to check and update AP interface for ${iface}`, err.message);
        });
      }
    }, 45000);
  }

  async checkAndUpdateNetworkConfig(iface) {
    if (!await r.verifyPermanentMAC(iface)) {
      this.log.error(`Permanent MAC address of ${iface} is not valid, ignore it`);
      return;
    }
    await ncm.acquireConfigRWLock(async () => {
      // applying and saving the persisted config would bypass the transaction, or run before the boot has prepared the environment
      // for the rollback of one a reboot cut off, so it waits for the transaction to end
      if (txn.isOpen() || txn.isBootRevert()) {
        this.log.info(`A config change transaction is in progress, update network config for ${iface} once it ends`);
        txn.deferUntilEnd(`wlan_conf_update:${iface}`, () => this.checkAndUpdateNetworkConfig(iface));
        return;
      }
      const currentConfig = await ncm.getActiveConfig();
      if (currentConfig && currentConfig.interface) { // assume "interface" exists under root
        if (!currentConfig.interface.wlan)
          currentConfig.interface.wlan = {};

        const wlanConfig = {};
        if (!currentConfig.interface.wlan[iface]) {
          wlanConfig[iface] = {
            enabled: true,
            wpaSupplicant: {},
            allowHotplug: true
          };
        }
        const apIntf = platform.getWifiAPInterface();
        if (apIntf && !currentConfig.interface.wlan[apIntf] && platform.getDefaultBaseIntf(apIntf) === iface) {
          wlanConfig[apIntf] = {
            enabled: true,
            allowHotplug: true
          };
        }
        if (Object.keys(wlanConfig).length === 0)
          return;
        currentConfig.interface.wlan = Object.assign({}, currentConfig.interface.wlan, wlanConfig);
        const errors = await ncm.tryApplyConfig(currentConfig).catch((err) => {
          this.log.error(`Failed to apply updated config`, err.message);
          return;
        });
        if (errors && errors.length != 0) {
          this.log.error(`Error occured while applying updated config`, errors);
          return;
        }
        currentConfig.ncid = util.generateUUID();
        this.log.info("New ncid generated", currentConfig.ncid);
        await ncm.saveConfig(currentConfig, false);
      }
    });
  }

  async checkAndUpdateAPInterface(baseIntf) {
    const apIntf = platform.getWifiAPInterface();
    if (!apIntf)
      return;
    const apPlugin = pl.getPluginInstance("interface", apIntf);
    if (!apPlugin)
      return;
    if (apPlugin.getBaseIntf() !== baseIntf)
      return;
    if (await apPlugin.isInterfacePresent())
      return;
    this.log.info(`${baseIntf} appears, create AP interface ${apIntf} ...`);
    await platform.createWLANInterface(apPlugin);
    if (!await apPlugin.isInterfacePresent()) {
      this.log.warn(`AP interface ${apIntf} is still not present after creation attempt`);
      return;
    }
    platform.clearMacCache(apIntf);
  }
}

module.exports = WlanConfUpdateSensor;
