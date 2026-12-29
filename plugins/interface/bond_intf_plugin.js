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

const Plugin = require('../plugin.js');
const InterfaceBasePlugin = require('./intf_base_plugin.js');
const { execFile } = require('child-process-promise');
const pl = require('../plugin_loader.js');
const _ = require('lodash');

class BondInterfacePlugin extends InterfaceBasePlugin {

  static async preparePlugin() {
    await execFile("sudo", ["modprobe", "bonding"]);
  }

  // A hash-only change needs neither a new bond nor a reapply of the interfaces above it.
  _hashPolicyOnly(next) {
    const prev = this.networkConfig;
    if (!prev || !next || prev.enabled !== true || prev.xmitHashPolicy === next.xmitHashPolicy)
      return false;
    // Match the loader's metadata rules, including regenerated UUIDs on lower bonds.
    const ignored = ["xmitHashPolicy", "extra", "meta.name"];
    if (!_.has(prev, "meta.type") && !_.has(next, "meta.type"))
      ignored.push("meta");
    return _.isEqual(_.omit(prev, ignored), _.omit(next, ignored));
  }

  getConfigChangeType(next) {
    return this._hashPolicyOnly(next) ? Plugin.CHANGE_SELF : super.getConfigChangeType(next);
  }

  onConfigChanged(changeType) {
    const pendingOther = this.isReapplyNeeded() && !this._hashOnly;
    super.onConfigChanged(changeType);
    this._hashOnly = changeType === Plugin.CHANGE_SELF && !pendingOther;
  }

  isFlushNeeded(next) {
    // The loader unsubscribes even when it skips the flush. Keep all dependencies,
    // including any IPv6 delegation source, across this in-place update.
    this._hashPublishers = this._hashOnly && this._hashPolicyOnly(next) ? this.changePublishers.slice() : null;
    return !this._hashPublishers && super.isFlushNeeded(next);
  }

  async apply() {
    const publishers = this._hashPublishers;
    this._hashPublishers = null;
    if (publishers && this._hashOnly) {
      for (const publisher of publishers)
        this.subscribeChangeFrom(publisher);
      // Explicitly removing the field restores the Linux default on a retained bond.
      const {xmitHashPolicy = "layer2"} = this.networkConfig;
      return this._applyXmitHashPolicy(xmitHashPolicy, true);
    }
    return super.apply();
  }

  async setSysOpts() {
    await super.setSysOpts();
    if (this.networkConfig.xmitHashPolicy !== undefined)
      await this._applyXmitHashPolicy(this.networkConfig.xmitHashPolicy);
  }

  async _applyXmitHashPolicy(policy, live = false) {
    // Surface errors on a live edit so the config transaction can roll back.
    // An unavailable policy at boot must not prevent the bond from coming up.
    const failed = message => {
      if (live)
        this.fatal(message);
      else
        this.log.error(message);
    };
    const {mode, sysOpts} = this.networkConfig;
    const key = "bonding/xmit_hash_policy";
    if (mode !== "802.3ad" && mode !== "balance-xor")
      return;
    if (sysOpts && Object.prototype.hasOwnProperty.call(sysOpts, key)) {
      this.log.warn(`Ignoring xmitHashPolicy on ${this.name} because sysOpts already sets ${key}`);
      return;
    }
    if (!["layer2", "layer2+3", "layer3+4", "encap2+3", "encap3+4"].includes(policy)) {
      return failed(`Unsupported bond xmitHashPolicy for ${this.name}`);
    }

    // sysfs returns the policy name and number, e.g. "encap3+4 4".
    const read = async () => {
      const value = await this._getSysFSClassNetValueOf(this.name, key);
      return value && value.split(/\s+/)[0];
    };
    if (await read() === policy)
      return;
    try {
      await execFile("sudo", ["ip", "link", "set", "dev", this.name, "type", "bond", "xmit_hash_policy", policy]);
    } catch (err) {
      return failed(`Failed to set xmit_hash_policy ${policy} on bond ${this.name}: ${err.message}`);
    }
    const actual = await read();
    if (!actual)
      this.log.warn(`Unable to verify xmit_hash_policy on bond ${this.name}`);
    else if (actual !== policy)
      return failed(`Expected xmit_hash_policy ${policy} on bond ${this.name}, got ${actual}`);
  }

  async flush() {
    await super.flush();
    if (this.networkConfig && this.networkConfig.enabled) {
      await execFile("sudo", ["ip", "link", "set", "dev", this.name, "down"]).catch((err) => {});
      if (!_.isEmpty(this.networkConfig.intf)) {
        // in rare cases, detachment will be deffered after bond is deleted, so explicitly detach slave interfaces here
        await execFile("sudo", ["ifenslave", "-d", this.name].concat(this.networkConfig.intf)).catch((err) => {});
      }
      await execFile("sudo", ["ip", "link", "delete", this.name]).catch((err) => {});
      // some newer linux kernel will bring down slave interfaces of a bond if the bond is deleted
      for (const intf of this.networkConfig.intf) {
        await execFile("sudo", ["ip", "link", "set", intf, "up"]).catch((err) => {});
      }
    }
  }

  // returns networkConfig[field] if it is in the supported list, otherwise the fallback. for fields
  // that are interpolated into a command, so they are held to what the driver documents
  _supportedOrDefault(field, supported, fallback) {
    const value = this.networkConfig[field];
    if (supported.includes(value))
      return value;
    if (value)
      this.log.error(`Unsupported bond ${field} for ${this.name}, using ${fallback}`, value);
    return fallback;
  }

  async createInterface() {
    const presentInterfaces = [];
    for (const intf of this.networkConfig.intf) {
      await execFile("sudo", ["ip", "addr", "flush", "dev", intf]).catch((err) => {});
      const intfPlugin = pl.getPluginInstance("interface", intf);
      if (intfPlugin) {
        this.subscribeChangeFrom(intfPlugin);
        if (await intfPlugin.isInterfacePresent() === false) {
          this.log.warn(`Interface ${intf} is not present yet`);
          continue;
        }
        presentInterfaces.push(intf);
      } else {
        this.fatal(`Lower interface plugin is not found ${intf}`);
      }
    }

    // supported mode list: balance-rr, active-backup, balance-xor, broadcast, 802.3ad, balance-tlb, balance-alb
    // default to balance-rr. mode is interpolated into the command below, so enforce that list
    const supportedModes = ["balance-rr", "active-backup", "balance-xor", "broadcast", "802.3ad", "balance-tlb", "balance-alb"];
    const mode = this._supportedOrDefault("mode", supportedModes, "balance-rr");
    await execFile("sudo", ["ip", "link", "add", this.name, "type", "bond", "mode", mode]).catch((err) => {
      this.log.debug(`Failed to create bond interface ${this.name} with mode ${mode}`, err.message);
    });
    // detach slave interfaces and add them back to ensure the MAC address of slave interfaces is updated after interface is re-added
    if (presentInterfaces.length > 0) {
      await execFile("sudo", ["ifenslave", "-d", this.name].concat(presentInterfaces)).catch((err) => {
        this.log.debug(`Failed to detach interfaces from bond ${this.name}`, err.message);
      });
    }
    if (mode === "802.3ad" && this.networkConfig.adSelect !== undefined) {
      // optional aggregator selection policy, the kernel default is "stable". set on its own rather
      // than on `ip link add`: after a soft upgrade the bond created by the previous version is
      // still there, since plugin_loader configures a new instance before its flush decision,
      // isFullFlushNeeded() compares the config with itself and only flushFast() runs, so
      // `ip link add` fails with EEXIST. the kernel only takes ad_select while the bond is down, and
      // the slaves are detached above. interfaceUpDown() brings the bond back up.
      // on failure the bond keeps its current value and still carries traffic
      const adSelect = this._supportedOrDefault("adSelect", ["stable", "bandwidth", "count"], "stable");
      // sysfs reads e.g. "stable 0". skip the admin down when the bond already has the value, so a
      // re-apply doesn't bounce the bond for nothing. an unreadable value is set anyway
      const current = await this._getSysFSClassNetValueOf(this.name, "bonding/ad_select");
      if (!current || current.split(" ")[0] !== adSelect) {
        await execFile("sudo", ["ip", "link", "set", "dev", this.name, "down"]).catch((err) => {});
        await execFile("sudo", ["ip", "link", "set", "dev", this.name, "type", "bond", "ad_select", adSelect]).catch((err) => {
          this.log.error(`Failed to set ad_select ${adSelect} on bond ${this.name}`, err.message);
        });
      }
    }
    if (presentInterfaces.length > 0) {
      await execFile("sudo", ["ifenslave", this.name].concat(presentInterfaces)).catch((err) => {
        this.log.error(`Failed to add interfaces to bond ${this.name}`, err.message);
      });
    }
    return true;
  }

  getDefaultMTU() {
    return 1500;
  }

  async getSubIntfs() {
    return this.networkConfig.intf;
  }

  async getActiveIntfs() {
    if (!this.networkConfig || _.isEmpty(this.networkConfig.intf))
      return [];
    const states = await Promise.all(this.networkConfig.intf.map(intf => this._getSysFSClassNetValueOf(intf, "bonding_slave/state")));
    return this.networkConfig.intf.filter((intf, i) => states[i] === "active");
  }

  isEthernetBasedInterface() {
    return true;
  }
}

module.exports = BondInterfacePlugin;
