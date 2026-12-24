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

const InterfaceBasePlugin = require('./intf_base_plugin.js');
const r = require('../../util/firerouter.js');
const log = require('../../util/logger.js')(__filename);
const fs = require('fs');
const Promise = require('bluebird');
const { exec, execFile } = require('child-process-promise');
const util = require('../../util/util.js');
const platform = require('../../platform/PlatformLoader.js').getPlatform();
const ntpViaDHCP = require('../dhcp/ntp_via_dhcp.js');

Promise.promisifyAll(fs);


class PhyInterfacePlugin extends InterfaceBasePlugin {

  static async preparePlugin() {
    // override ethernet kernel module
    await platform.overrideEthernetKernelModule();
    // after the driver reload above, which drops the ports for a moment, and before anything reads
    // port names, a port that failed to probe gets its saved name back. Then the mapping is recorded,
    // as fireboot records it only at boot, before an upgrade, and a box can run weeks before rebooting
    await execFile("bash", ["-c", `source ${r.getFireRouterHome()}/platform/platform.sh && { remap_eth_interfaces; record_eth_interfaces; }`]).catch((err) => {
      log.error("Failed to remap or record ethernet interfaces", err.message);
    });
    // configure ethernet
    await platform.configEthernet();
    // copy dhclient hook script
    await exec(`sudo rm -f /etc/dhcp/dhclient-exit-hooks.d/firerouter_*`).catch((err) => {});
    await execFile("sudo", ["cp", `${r.getFireRouterHome()}/scripts/firerouter_dhclient_update_rt`, "/etc/dhcp/dhclient-exit-hooks.d/"]);
    await execFile("sudo", ["cp", `${r.getFireRouterHome()}/scripts/firerouter_dhclient_ip_change`, "/etc/dhcp/dhclient-exit-hooks.d/"]);
    await ntpViaDHCP.installHook();
    // copy dhcpcd hook script
    if (!fs.existsSync('/lib/dhcpcd/dhcpcd-run-hooks')) {
      await execFile("sudo", ["cp", `${r.getFireRouterHome()}/scripts/firerouter_dhcpcd_run_hooks`, "/lib/dhcpcd/dhcpcd-run-hooks"]);
    }
    await exec(`sudo rm -r /lib/dhcpcd/dhcpcd-hooks/firerouter_*`).catch((err) => {});
    await execFile("sudo", ["cp", `${r.getFireRouterHome()}/scripts/firerouter_dhcpcd_update_rt`, "/lib/dhcpcd/dhcpcd-hooks/"]);
    await execFile("sudo", ["cp", `${r.getFireRouterHome()}/scripts/firerouter_dhcpcd_record_pd`, "/lib/dhcpcd/dhcpcd-hooks/"]);
    await execFile("sudo", ["cp", `${r.getFireRouterHome()}/scripts/firerouter_dhcpcd_record_lease`, "/lib/dhcpcd/dhcpcd-hooks/"]);
    await execFile("sudo", ["cp", `${r.getFireRouterHome()}/scripts/firerouter_dhcpcd_resolv_dns6`, "/lib/dhcpcd/dhcpcd-hooks/"]);
    await execFile("sudo", ["cp", `${r.getFireRouterHome()}/scripts/firerouter_dhcpcd_common`, "/lib/dhcpcd/dhcpcd-hooks/"]);
    // copy services
    await execFile("sudo", ["cp", `${r.getFireRouterHome()}/scripts/firerouter_dhclient@.service`, "/etc/systemd/system/"]);
    await execFile("sudo", ["cp", `${r.getFireRouterHome()}/scripts/firerouter_dhcpcd6@.service`, "/etc/systemd/system/"]);
    await execFile("sudo", ["cp", `${r.getFireRouterHome()}/scripts/firerouter_ndppd@.service`, "/etc/systemd/system/"]);
    await execFile("sudo", ["cp", `${r.getFireRouterHome()}/scripts/firerouter_mcproxy@.service`, "/etc/systemd/system/"]);
  }

  async prepareEnvironment() {
    await super.prepareEnvironment();
    if (this.networkConfig.enabled) {
      const maxTxRing = await exec(`sudo ethtool -g ${this.name} | grep "^TX:" | head -n 1 | awk '{print $2}'`).then((result) => result.stdout.trim()).catch((err) => null);
      const maxRxRing = await exec(`sudo ethtool -g ${this.name} | grep "^RX:" | head -n 1 | awk '{print $2}'`).then((result) => result.stdout.trim()).catch((err) => null);
      // these are interpolated into the command below, and a ring size ethtool accepts is a
      // positive integer - a plain Number() would also let a negative or Infinity through
      const txRingBuffer = util.toBoundedInt(this.networkConfig.txBuffer, 1) || util.toBoundedInt(maxTxRing, 1) || 4096;
      const rxRingBuffer = util.toBoundedInt(this.networkConfig.rxBuffer, 1) || util.toBoundedInt(maxRxRing, 1) || 4096;
      this.log.info(`Set TX ring to ${txRingBuffer}, RX ring to ${rxRingBuffer} on ${this.name}`);
      await execFile("sudo", ["ethtool", "-G", this.name, "tx", String(txRingBuffer), "rx", String(rxRingBuffer)]).catch((err) => {});
    }
  }

  getDefaultMTU() {
    return 1500;
  }

  isEthernetBasedInterface() {
    return true;
  }

}

module.exports = PhyInterfacePlugin;
