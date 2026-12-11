/*    Copyright 2025 Firewalla Inc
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

const WireguardInterfacePlugin = require('./wireguard_intf_plugin.js');

const { execFile } = require('child-process-promise');
const r = require('../../util/firerouter.js');
const fs = require('fs');

const platform = require('../../platform/PlatformLoader.js').getPlatform();

// const bindIntfRulePriority = 5999;

const AMNEZIAWG_NAME = 'amneziawg';
const Promise = require('bluebird');
Promise.promisifyAll(fs);

class AmneziawgInterfacePlugin extends WireguardInterfacePlugin {

  constructor(name) {
    super(name);
    this.wireguardType = AMNEZIAWG_NAME;
    this.iptablesChainName = "FR_AMNEZIA_WG";
    this.wgCmd = platform.getAwgBinPath();
  }
 
  static async preparePlugin() {
    // wireguard module will help to load all dependency module
    await execFile("sudo", ["modprobe", "wireguard"]);
    await platform.installKernelModule(AMNEZIAWG_NAME);
    await platform.resolveAwgBinPath();
    await execFile("mkdir", ["-p", `${r.getUserConfigFolder()}/${AMNEZIAWG_NAME}`]);
  }

  isFlushNeeded(newConfig) {
    return !this._isRebindOnly(newConfig);
  }

  async flush() {
    await super.flush();
  }

  _getInterfaceConfPath() {
    return `${r.getUserConfigFolder()}/${this.wireguardType}/${this.name}.conf`;
  }

  getDefaultMTU() {
    // since official amneziawg client (both mac and windows) is using 1376 as MTU, we use the same value here
    return 1376;
  }


  _addObfuscationOptions(entries, networkConfig) {
    const obfuscationKeys = [
      'jc', 'jmin', 'jmax',
      's1', 's2', 's3', 's4',
      'h1', 'h2', 'h3', 'h4',
      'i1', 'i2', 'i3', 'i4', "i5"
    ];
    for (const key of obfuscationKeys) {
      if (networkConfig[key]) {
        entries.push(`${key.toUpperCase()} = ${networkConfig[key]}`);
      }
    }
  }
}

module.exports = AmneziawgInterfacePlugin;