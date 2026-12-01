/*    Copyright 2020 Firewalla Inc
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

const { execFile } = require('child-process-promise');
const fs = require('fs');
const Promise = require('bluebird');
const pl = require('../plugin_loader.js');
const event = require('../../core/event.js');
const routing = require('../../util/routing.js');
const ip = require('ip');
const _ = require('lodash');
Promise.promisifyAll(fs);
const Address6 = require('ip-address').Address6;
const Plugin = require('../plugin.js');

class OpenVPNInterfacePlugin extends InterfaceBasePlugin {
  // this is a semi-stub now, it is not used to bring up to shutdown interface
  // however, it still can be used to get state of OpenVPN tunnel interface and populate routing table
  // it can also be referred in other plugins, e.g., dns

  static async preparePlugin() {

  }

  async flushIP() {

  }

  async createInterface() {
    // stub implmentation
    const up = await execFile("ip", ["link", "show", "dev", this.name]).then(() => true).catch(() => false);
    // a tricky to change enabled status of networkConfig in memory, other plugins that are dependent on this plugin can read this change
    this._linkUp = up;
    this.networkConfig.enabled = up;
    return true;
  }

  // the configured enabled stays apart from the link state written over it in memory
  async configure(networkConfig) {
    this._configuredEnabled = networkConfig && networkConfig.enabled;
    await super.configure(networkConfig);
    if (this.networkConfig && this._linkUp !== undefined)
      this.networkConfig.enabled = this._linkUp;
  }

  // a config that differs only by the link state written over enabled is not a change, so that every config apply does not
  // rebuild the interface and the plugins that depend on it. A reapply another change asked for is kept
  getConfigChangeType(newConfig) {
    if (this._linkUp !== undefined && newConfig && newConfig.enabled === this._configuredEnabled
      && _.isEqual(_.omit(this.networkConfig, "enabled"), _.omit(newConfig, "enabled")))
      return this.isReapplyNeeded() ? Plugin.CHANGE_FULL : Plugin.CHANGE_NONE;
    return super.getConfigChangeType(newConfig);
  }

  async interfaceUpDown() {
    
  }

  async changeIpv4RoutingTables() {
    if (this.networkConfig.type === "server") {
      const up = await execFile("ip", ["link", "show", "dev", this.name]).then(() => true).catch(() => false);
      if (up) {
        const subnet = await fs.readFileAsync(`/etc/openvpn/ovpn_server/${this.networkConfig.instance || "server"}.subnet`, {encoding: "utf8"})
          .then(content => content.trim())
          .catch((err) => {
            this.log.verbose(`No subnet file for openvpn ${this.name} ${this.networkConfig.instance}`, err.message);
            return null;
          });
        const peer = await fs.readFileAsync(`/etc/openvpn/ovpn_server/${this.networkConfig.instance || "server"}.gateway`, {encoding: "utf8"})
          .then(content => content.trim())
          .catch((err) => {
            this.log.verbose(`No gateway file for openvpn ${this.name} ${this.networkConfig.instance}`, err.message);
            return null;
          });
        // peer can be optional
        if (subnet) {
          await routing.addRouteToTable(`${subnet}`, peer, this.name, routing.RT_WAN_ROUTABLE).catch((err) => {});
          if (this.networkConfig.isolated !== true) {
            // routable to/from other routable lans
            await routing.addRouteToTable(`${subnet}`, peer, this.name, routing.RT_LAN_ROUTABLE).catch((err) => {});
          }
          await routing.addRouteToTable(`${subnet}`, peer, this.name, `${this.name}_local`).catch((err) => {});
          await routing.addRouteToTable(`${subnet}`, peer, this.name, `${this.name}_default`).catch((err) => {});
        }
      }
    }
  }

  async changeIpv6RoutingTables() {
    if (this.networkConfig.type === "server") {
      const up = await execFile("ip", ["-6", "link", "show", "dev", this.name]).then(() => true).catch(() => false);
      if (up) {
        const subnet = await fs.readFileAsync(`/etc/openvpn/ovpn_server/${this.networkConfig.instance || "server"}.subnet6`, {encoding: "utf8"})
          .then(content => content.trim())
          .catch((err) => {
            this.log.verbose(`No subnet6 file for openvpn ${this.name} ${this.networkConfig.instance}`, err.message);
            return null;
          });
        const peer = await fs.readFileAsync(`/etc/openvpn/ovpn_server/${this.networkConfig.instance || "server"}.gateway6`, {encoding: "utf8"})
          .then(content => content.trim())
          .catch((err) => {
            this.log.verbose(`No gateway6 file for openvpn ${this.name} ${this.networkConfig.instance}`, err.message);
            return null;
          });
        if (subnet) {
          await routing.addRouteToTable(`${subnet}`, peer, this.name, routing.RT_WAN_ROUTABLE, null, 6).catch((err) => {});
          if (this.networkConfig.isolated !== true) {
            // routable to/from other routable lans
            await routing.addRouteToTable(`${subnet}`, peer, this.name, routing.RT_LAN_ROUTABLE, null, 6).catch((err) => {});
          }
          await routing.addRouteToTable(`${subnet}`, peer, this.name, `${this.name}_local`, null, 6).catch((err) => {});
          await routing.addRouteToTable(`${subnet}`, peer, this.name, `${this.name}_default`, null, 6).catch((err) => {});
        }
      }
    }
  }

  async changeRoutingTables() {
    // stub implementation
    await super.changeRoutingTables();
    await this.changeIpv4RoutingTables();
    await this.changeIpv6RoutingTables();
  }

  hasHardwareAddress() {
    return false;
  }

  onEvent(e) {
    // stub implementation
    if (!event.isLoggingSuppressed(e))
      this.log.info("Received event", e);
    const eventType = event.getEventType(e);
    switch (eventType) {
      case event.EVENT_IF_UP: 
      case event.EVENT_IF_DOWN: {
        this._reapplyNeeded = true;
        this.propagateConfigChanged(Plugin.CHANGE_FULL);
        pl.scheduleReapply();
        break;
      }
      default:
    }
  }

  async getIPv4Addresses() {
    const ip4s = []
    // check if file /sys/class/net/${this.name} exists
    const fileExists = await fs.accessAsync(`/sys/class/net/${this.name}`, fs.constants.F_OK).then(() => true).catch(() => false);
    if (!fileExists) {
      return ip4s;
    }
    const localIp = await fs.readFileAsync(`/etc/openvpn/ovpn_server/${this.networkConfig.instance || "server"}.local`, { encoding: "utf8" })
      .then(content => content.trim())
      .catch((err) => {
        this.log.verbose(`Failed to read .local file for openvpn ${this.name} ${this.networkConfig.instance}, probably because of file was removed by server_down.sh hook`, err.message);
        return null;
      });
    if (localIp) {
      const addr = localIp.split('/')[0];
      const mask = localIp.split('/')[1] || "255.255.255.255";
      const subnet = ip.subnet(addr, mask);
      const ip4 = `${addr}/${subnet.subnetMaskLength}`;
      ip4s.push(ip4);
    }
    return ip4s;
  }

  async getIPv6Addresses() {
    const ip6s = []
    // check if file /sys/class/net/${this.name} exists
    const fileExists = await fs.accessAsync(`/sys/class/net/${this.name}`, fs.constants.F_OK).then(() => true).catch(() => false);
    if (!fileExists) {
      return ip6s;
    }
    const localIp = await fs.readFileAsync(`/etc/openvpn/ovpn_server/${this.networkConfig.instance || "server"}.local6`, { encoding: "utf8" })
      .then(content => content.trim())
      .catch((err) => {
        this.log.verbose(`Failed to read .local file for openvpn ${this.name} ${this.networkConfig.instance}`, err.message);
        return null;
      });
    if (localIp) {
      const addr = localIp.split('/')[0];
      if (new Address6(addr).isValid()) {
        const mask = localIp.split('/')[1] || "64";
        const ip6 = `${addr}/${mask}`;
        ip6s.push(ip6);
      }
    }
    return ip6s;
  }

  async state() {
    // stub implementation
    const state = await super.state();
    const up = await execFile("ip", ["link", "show", "dev", this.name]).then(() => true).catch(() => false);
    if (up) {
      if (this.networkConfig.type === "server") {
        const ip4s = await this.getIPv4Addresses();
        if (!_.isEmpty(ip4s)) {
          state.ip4s = ip4s;
          state.ip4 = ip4s[0];
        }
        const ip6s = await this.getIPv6Addresses();
        if (!_.isEmpty(ip6s)) {
          state.ip6 = ip6s;
        }
      }
    }
    if (!state.mac)
    // a place holder for mac address
      state.mac = "02:01:11:11:11:11"
    return state;
  }

  async applyIpSettings() {
    return;
  }
  async applyIpv6Settings() {
    return;
  }

}

module.exports = OpenVPNInterfacePlugin;