/*    Copyright 2019 - 2020 Firewalla Inc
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

const dhcpServiceFileTemplate = __dirname + "/firerouter_dhcp.template.service";
const dhcpScriptTemplate = __dirname + "/dhcp.template.sh";

const { exec, execFile } = require('child-process-promise');

const r = require('../../util/firerouter.js');
const util = require('../../util/util.js');
const fs = require('fs');
const Promise = require('bluebird');
Promise.promisifyAll(fs);
const pl = require('../plugin_loader.js');
const _ = require('lodash');
const { Address4 } = require('ip-address');

const dhcpConfDir = r.getUserConfigFolder() + "/dhcp/conf";
const dhcpHostsDir = r.getUserConfigFolder() + "/dhcp/hosts2";
const dhcpRuntimeDir = r.getRuntimeFolder() + "/dhcp";

const restarter = require('../../util/service_restarter.js').getRestarter("firerouter_dhcp");

class DHCPPlugin extends Plugin {

  static async preparePlugin() {
    await this.createDirectories();
    await this.installSystemService();
    await this.installDHCPScript();
  }

  static async createDirectories() {
    await execFile("mkdir", ["-p", dhcpConfDir]);
    await execFile("mkdir", ["-p", dhcpHostsDir]);
    await execFile("mkdir", ["-p", dhcpRuntimeDir]);
    await execFile("mkdir", ["-p", r.getTempFolder()])
  }

  static async installSystemService() {
    let content = await fs.readFileAsync(dhcpServiceFileTemplate, {encoding: 'utf8'});
    content = content.replace("%WORKING_DIRECTORY%", r.getFireRouterHome());
    content = content.replace("%DHCP_DIRECTORY%", r.getTempFolder());
    const targetFile = r.getTempFolder() + "/firerouter_dhcp.service";
    await fs.writeFileAsync(targetFile, content);
    await execFile("sudo", ["cp", targetFile, "/etc/systemd/system"]);
  }

  static async installDHCPScript() {
    let content = await fs.readFileAsync(dhcpScriptTemplate, {encoding: 'utf8'});
    content = content.replace("%FIREROUTER_HOME%", r.getFireRouterHome());
    content = content.replace("%FIREROUTER_HOME%", r.getFireRouterHome());
    const targetFile = r.getTempFolder() + "/dhcp.sh";
    await fs.writeFileAsync(targetFile, content);
  }

  _getConfFilePath() {
    return `${dhcpConfDir}/${this.name}.conf`;
  }

  // whether the shared dnsmasq has this instance's conf: null if the interface needs none, e.g. a disabled or absent LAN.
  // apply skips writing it, without an error, while the interface is not present
  async getServiceConf() {
    const intf = pl.getPluginInstance("interface", this.name);
    if (!intf || !intf.isServedLAN())
      return null;
    return {configured: await fs.accessAsync(this._getConfFilePath(), fs.constants.F_OK).then(() => true).catch(() => false)};
  }

  async flush() {
    this.log.info("Flushing dhcp", this.name);
    const confPath = this._getConfFilePath();
    await fs.unlinkAsync(confPath).catch((err) => {});
    await this._removeRelayReplyRules();
    this._restartService();
  }

  async writeDHCPConfFile(iface, tags, from, to, subnetMask, leaseTime, gateway, nameservers, searchDomains, extraOptions = {}) {
    tags = tags || [];
    nameservers = nameservers || [];
    searchDomains = searchDomains || [];
    let extraTags = "";
    if (tags.length > 0) {
      extraTags = tags.map(tag => `tag:${tag}`).join(",") + ",";
    }
    
    const dhcpRange = `dhcp-range=tag:${iface},${extraTags}${from},${to},${subnetMask},${leaseTime}`;
    const dhcpOptions = [];
    if (gateway)
      dhcpOptions.push(`dhcp-option=tag:${iface},${extraTags}3,${gateway}`);
    if (nameservers.length > 0)
      dhcpOptions.push(`dhcp-option=tag:${iface},${extraTags}6,${nameservers.join(",")}`);
    if (searchDomains.length > 0)
      dhcpOptions.push(`dhcp-option=tag:${iface},${extraTags}119,${searchDomains.join(",")}`);

    let useDhcpBoot = extraOptions.hasOwnProperty("66") && extraOptions.hasOwnProperty("67");
    if (useDhcpBoot) {
      dhcpOptions.push(`dhcp-boot=tag:${iface},${extraTags}${extraOptions["67"]},${new Address4(extraOptions["66"]).isValid() ? `,${extraOptions["66"]}` : extraOptions["66"]}`);
      dhcpOptions.push(`dhcp-option=tag:${iface},${extraTags}66,${extraOptions["66"]}`);
    }
    if (Object.keys(extraOptions).length > 0) {
      for (const key of Object.keys(extraOptions)) {
        const option = extraOptions[key];
        if ((key === "66" || key === "67") && useDhcpBoot)
          continue;
        // value can be either a literal string or an object.
        if (!_.isObject(option))
          dhcpOptions.push(`dhcp-option=tag:${iface},${extraTags}${key},${option}`);
        else // if it is an object, dhcp-option-force can be used if force is set to true
          dhcpOptions.push(`dhcp-option${option.force === true ? "-force" : ""}=tag:${iface},${extraTags}${key},${option.value}`);
      }
    }
    
    const content = `${dhcpRange}\n${dhcpOptions.join("\n")}`;
    await fs.writeFileAsync(this._getConfFilePath(), content);
  }

  // one dhcp-relay line per remote server, giaddr is the address of this network on the box
  async writeDHCPRelayConfFile(giaddr, servers) {
    const content = servers.map(server => `dhcp-relay=${giaddr},${server}`).join("\n");
    await fs.writeFileAsync(this._getConfFilePath(), content);
  }

  _relayRuleComment() {
    return `dhcp-relay-${this.name}`;
  }

  // the server answers the relay agent address (server:67 -> giaddr:67), conntrack sees that as a new
  // connection and the wan input drop would catch it when the server is reached through a wan
  async _addRelayReplyRules(giaddr, servers) {
    await this._removeRelayReplyRules();
    for (const server of servers) {
      // a missing rule only breaks this relay, don't fail the apply of the whole config
      await exec(util.wrapIptables(`sudo iptables -w -A FR_DHCP_RELAY -s ${server} -d ${giaddr} -p udp --sport 67 --dport 67 -m comment --comment ${this._relayRuleComment()} -j ACCEPT`)).catch((err) => {
        this.log.warn(`Failed to allow dhcp relay replies from ${server} on ${this.name}`, err.message);
      });
    }
  }

  // the rules of this network as the argument lists that delete them. They are read back from the chain,
  // not kept in memory, so a restarted firerouter still finds what the previous process added
  async _listRelayReplyRules() {
    // no chain yet means no rules
    const {stdout} = await execFile("sudo", ["iptables", "-w", "-S", "FR_DHCP_RELAY"]).catch(() => ({stdout: ""}));
    return stdout.split("\n").map(line => line.split(" ").map(arg => arg.replace(/^"(.*)"$/, "$1")))
      .filter(args => args[0] === "-A" && args[args.indexOf("--comment") + 1] === this._relayRuleComment())
      .map(args => ["iptables", "-w", "-D", ...args.slice(1)]);
  }

  async _removeRelayReplyRules() {
    const rules = await this._listRelayReplyRules();
    // the common case, no relay anywhere: one listing is all it costs
    if (rules.length === 0)
      return;
    for (const args of rules)
      await execFile("sudo", args).catch((err) => {});
    const left = await this._listRelayReplyRules();
    if (left.length > 0)
      this.log.warn(`${left.length} dhcp relay reply rule(s) of ${this.name} could not be removed`);
  }

  _restartService() {
    restarter.schedule();
  }

  // null while the interface is not present yet
  async _resolveInterface() {
    let iface = this.name;
    if (iface.includes(":")) {
      // virtual interface, need to strip suffix
      iface = this.name.substr(0, this.name.indexOf(":"));
    }
    const ifacePlugin = pl.getPluginInstance("interface", this.name);
    if (!ifacePlugin) {
      this.fatal(`Interface plugin ${this.name} is not found`);
    }
    // in case prefix delegation is used, address may be changed dynamically
    this.subscribeChangeFrom(ifacePlugin);
    if (await ifacePlugin.isInterfacePresent() === false) {
      this.log.warn(`Interface ${this.name} is not present yet`);
      return null;
    }
    return {iface, ifacePlugin};
  }

  async apply() {
    const resolved = await this._resolveInterface();
    if (!resolved)
      return;
    const {iface, ifacePlugin} = resolved;
    // a relay entry may still carry local server fields, they are not used
    if (this.networkConfig.relay) {
      const ip4s = await ifacePlugin.getIPv4Addresses();
      // skip rather than throw: an apply error makes the whole previous config be applied again
      if (_.isEmpty(ip4s)) {
        this.log.warn(`Interface ${this.name} has no ipv4 address to relay dhcp from`);
        return;
      }
      const giaddr = ip4s[0].split("/")[0];
      // a server on this network already hears the clients, relaying to it delivers each request twice
      const subnet = new Address4(ip4s[0]);
      const [onNet, servers] = _.partition(this.networkConfig.relay.servers, server => new Address4(server).isInSubnet(subnet));
      if (!_.isEmpty(onNet))
        this.log.info(`Not relaying dhcp on ${this.name} to ${onNet.join(",")}, on the same network`);
      await this.writeDHCPRelayConfFile(giaddr, servers);
      await this._addRelayReplyRules(giaddr, servers);
    } else {
      await this._removeRelayReplyRules();
      await this.writeDHCPConfFile(iface, this.networkConfig.tags, this.networkConfig.range.from, this.networkConfig.range.to, this.networkConfig.subnetMask,
        this.networkConfig.lease, this.networkConfig.gateway, this.networkConfig.nameservers, this.networkConfig.searchDomain, this.networkConfig.extraOptions);
    }
    this._restartService();
  }
}

module.exports = DHCPPlugin;