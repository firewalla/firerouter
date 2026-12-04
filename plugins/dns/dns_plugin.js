/*    Copyright 2019 Firewalla Inc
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

const _ = require('lodash');
const {Address4, Address6} = require('ip-address');
const Plugin = require('../plugin.js');
const pl = require('../plugin_loader.js');
const event = require('../../core/event.js');

const dnsServiceFileTemplate = __dirname + "/firerouter_dns.template.service";
const dnsScriptTemplate = __dirname + "/dns.template.sh";

const { exec, execFile } = require('child-process-promise');

const r = require('../../util/firerouter');
const util = require('../../util/util.js');
const fs = require('fs');
const Promise = require('bluebird');
Promise.promisifyAll(fs);

const log = require('../../util/logger.js')('DNSPlugin');

let _restartTask = null;

// how long a stopped sibling instance gets to give up its socket, checked every interval
const RELEASE_POLLS = 5;
const RELEASE_POLL_INTERVAL_MS = 200;

const dnsConfTemplate = r.getFireRouterHome() + "/etc/dnsmasq.dns.conf.template";

class DNSPlugin extends Plugin {

  static async preparePlugin() {
    await execFile("sudo", ["cp", "-f", `${r.getFireRouterHome()}/scripts/rsyslog.d/13-dnsmasq.conf`, "/etc/rsyslog.d/"]);
    await execFile("sudo", ["cp", "-f", `${r.getFireRouterHome()}/scripts/rsyslog.d/16-firerouter-dns.conf`, "/etc/rsyslog.d/"]);
    await this.createDirectories();
    await this.installDNSScript();
    await this.installSystemService();
    await this.cleanupLocalhostDnsConf();
  }

  // Find a dead localhost upstream in a scanned conf's content, given whether its port is
  // listening. Returns null when there's nothing to delete, otherwise the port and whether other
  // directives ride along in the same file.
  static _findDeadLocalhostUpstream(content, listening) {
    const match = content.match(/server=127\.0\.0\.1#(\d+)/);
    if (!match || listening) return null;
    const lines = content.split('\n').map(l => l.trim()).filter(Boolean);
    return { port: match[1], mixed: lines.length > 1 };
  }

  static _parseListeningPorts(ssOutput) {
    const ports = new Set();
    for (const line of ssOutput.split('\n')) {
      for (const token of line.trim().split(/\s+/)) {
        const matched = token.match(/:(\d+)$/);
        if (!matched) continue;
        ports.add(matched[1]);
        break;
      }
    }
    return ports;
  }

  // Remove localhost-upstream confs whose port isn't listening yet (boot gap guard).
  // Only runs once per boot via a /dev/shm marker; skipped on plain firerouter restarts
  static async cleanupLocalhostDnsConf() {
    const marker = '/dev/shm/firerouter_dns_boot_cleanup_done';
    const alreadyRun = await fs.accessAsync(marker).then(() => true).catch(() => false);
    if (alreadyRun) return;

    const confDir = `${r.getFirewallaUserConfigFolder()}/dnsmasq`;
    const { stdout } = await execFile("grep", ["-rl", "server=127\\.0\\.0\\.1#", confDir]).catch(() => ({ stdout: '' }));
    const confs = stdout.trim().split('\n').filter(Boolean);
    const { stdout: ssOutput } = await exec("ss -lntu").catch(() => ({ stdout: '' }));
    const listeningPorts = this._parseListeningPorts(ssOutput);
    for (const conf of confs) {
      const content = await fs.readFileAsync(conf, 'utf8').catch(() => '');
      const match = content.match(/server=127\.0\.0\.1#(\d+)/);
      if (!match) continue;
      const listening = listeningPorts.has(match[1]);
      const decision = this._findDeadLocalhostUpstream(content, listening);
      if (!decision) continue;
      if (decision.mixed)
        // deleting anyway per the dead-port rule, but flagged since other directives go with it.
        log.warn(`${conf} has a dead localhost upstream (port ${decision.port}) mixed with other directives, deleting the whole file - please check manually`);
      await fs.unlinkAsync(conf).catch(() => {});
    }

    await fs.writeFileAsync(marker, '').catch(() => {});
  }

  // vc_<profileId>.conf sends a VPN client's devices to the VPN's DNS server, or drops them with
  // server=// while the tunnel is down. The _soft/_hard confs only point at route directories
  static _isVPNClientDnsConf(name) {
    return /^vc_.+\.conf$/.test(name) && !/_(soft|hard)\.conf$/.test(name);
  }

  // firemain writes the confs back when it sets up the VPN clients
  static async removeVPNClientDnsConfs() {
    const confDir = `${r.getFirewallaUserConfigFolder()}/dnsmasq`;
    const names = (await fs.readdirAsync(confDir).catch(() => [])).filter(name => this._isVPNClientDnsConf(name));
    if (_.isEmpty(names))
      return names;
    log.warn(`Removing VPN client dns confs ${names.join(",")}, DNS of their devices goes out of the WAN until firemain restores them`);
    for (const name of names)
      await fs.unlinkAsync(`${confDir}/${name}`).catch((err) => {
        log.error(`Failed to remove ${confDir}/${name}`, err.message);
      });
    this.scheduleRestartService();
    return names;
  }

  static async createDirectories() {
    await execFile("mkdir", ["-p", `${r.getUserConfigFolder()}/dnsmasq`]).catch((err) => {});
    await execFile("mkdir", ["-p", `${r.getRuntimeFolder()}/dnsmasq`]).catch((err) => {});
    await execFile("mkdir", ["-p", r.getTempFolder()]).catch((err) => {});
    await execFile("mkdir", ["-p", `${r.getFirewallaUserConfigFolder()}/dnsmasq_local`]).catch((err) => {});
  } 

  static async installSystemService() {
    let content = await fs.readFileAsync(dnsServiceFileTemplate, {encoding: 'utf8'});
    content = content.replace(/%WORKING_DIRECTORY%/g, r.getFireRouterHome());
    content = content.replace(/%DNS_DIRECTORY%/g, r.getTempFolder());
    const targetFile = r.getTempFolder() + "/firerouter_dns.service";
    await fs.writeFileAsync(targetFile, content);
    await execFile("sudo", ["cp", targetFile, "/etc/systemd/system"]);
  }

  static async installDNSScript() {
    let content = await fs.readFileAsync(dnsScriptTemplate, {encoding: 'utf8'});
    content = content.replace(/%FIREROUTER_HOME%/g, r.getFireRouterHome());
    const targetFile = r.getTempFolder() + "/dns.sh";
    await fs.writeFileAsync(targetFile, content);
  }

  async flush() {
    const confPath = this._getConfFilePath();
    await fs.unlinkAsync(confPath).catch((err) => {});
    await fs.unlinkAsync(this._getResolvFilePath()).catch((err) => {});
    // do not touch firewalla user config dnsmasq directory in flush()
    this._restartService();
  }

  // a dependency reapplied, e.g. routing on a WAN change, applies the instance again without a change of its own config,
  // apply() then restarts dnsmasq only if its conf or upstream link changed, so LAN DNS stays up meanwhile
  isFlushNeeded(newConfig) {
    return !_.isEqual(this.networkConfig, newConfig);
  }

  _getConfFilePath() {
    return `${r.getFireRouterHome()}/etc/dnsmasq.dns.${this.name}.conf`;
  }

  _getResolvFilePath() {
    return `${r.getUserConfigFolder()}/dnsmasq/${this.name}.resolv.conf`;
  }

  async prepareEnvironment() {
    await execFile("mkdir", ["-p", `${r.getFirewallaUserConfigFolder()}/dnsmasq/${this._intfUuid}`]).catch((err) => {});
  }

  async _findWANWithNameservers(wanIntfPlugins, requireCarrier = false) {
    for (const wanIntfPlugin of wanIntfPlugins) {
      // fs.existsSync will return false if the (recursive) symlink points to a non-existing file
      if (!fs.existsSync(r.getInterfaceResolvConfPath(wanIntfPlugin.name)))
        continue;
      if (!await wanIntfPlugin.isInterfacePresent())
        continue;
      // isInterfacePresent only means the netdev is there, so an unplugged WAN passes it with the
      // nameservers of its last lease still in its resolv.conf
      if (requireCarrier && await wanIntfPlugin.carrierState() !== "1")
        continue;
      if (_.isEmpty(await wanIntfPlugin.getDNSNameservers()))
        continue;
      return wanIntfPlugin;
    }
    return null;
  }

  // a DHCP WAN with a carrier whose resolv.conf is about to be filled: a DHCPv4 WAN without an IPv4
  // address yet, or DHCP/DHCPv6/RA already gave nameservers that applyDnsSettings has not written (it
  // waits for the apply lock). A static WAN has nothing that would fill it, so it is never awaiting
  async _findWANAwaitingNameservers(wanIntfPlugins) {
    for (const wanIntfPlugin of wanIntfPlugins) {
      if (!wanIntfPlugin.isDHCP() || !await wanIntfPlugin.isInterfacePresent() || await wanIntfPlugin.carrierState() !== "1")
        continue;
      if (_.get(wanIntfPlugin, "networkConfig.dhcp") && _.isEmpty(await wanIntfPlugin.getIPv4Addresses().catch(() => null)))
        return wanIntfPlugin;
      if (!_.isEmpty(await wanIntfPlugin.getOrigDNSNameservers()) || !_.isEmpty(await wanIntfPlugin.getOrigDNS6Nameservers()))
        return wanIntfPlugin;
    }
    return null;
  }

  // a WAN that still has a carrier in any of the lists beats one without in all of them: the inUse
  // seq fallback and getAllWANPlugins() are both ordered by seq, which puts the (wired) primary
  // first even while it is down. Falling back to a WAN with no carrier keeps an upstream at all
  // when nothing is connected.
  async _findTentativeWAN(wanIntfPluginLists) {
    for (const requireCarrier of [true, false]) {
      for (const wanIntfPlugins of wanIntfPluginLists) {
        const intfPlugin = await this._findWANWithNameservers(wanIntfPlugins, requireCarrier);
        if (intfPlugin)
          return intfPlugin;
      }
    }
    return null;
  }

  // in load_balance a standby backup gets its DNS host routes removed and reinstalled with
  // dns: false (RoutingPlugin._applyBackupWanRoutes), so its nameservers would be queried over the
  // active WAN's default route instead of the backup, which fails for a resolver only the backup
  // can reach. primary_standby routes its backups through the same loop as every other WAN, which
  // keeps their DNS routes, so there they stay eligible.
  _isStandbyBackup(routingPlugin, intfPlugin) {
    if (_.get(routingPlugin, "networkConfig.default.type") !== "load_balance")
      return false;
    const state = routingPlugin.getWANConnState && routingPlugin.getWANConnState(intfPlugin.name);
    return Boolean(state && state.backup === true && state.active !== true);
  }

  // replaces the resolv.conf with a link to target in one rename, dnsmasq never sees it missing. true if the target changed
  async _replaceResolvLink(target) {
    const resolvPath = this._getResolvFilePath();
    if (await fs.readlinkAsync(resolvPath).catch(() => null) === target)
      return false;
    const tmpPath = `${resolvPath}.tmp`;
    await fs.unlinkAsync(tmpPath).catch((err) => {});
    await fs.symlinkAsync(target, tmpPath);
    await fs.renameAsync(tmpPath, resolvPath);
    return true;
  }

  // writes the nameservers in one rename, unchanged content is left alone as dnsmasq clears its cache on a reread
  async _replaceResolvContent(content) {
    const resolvPath = this._getResolvFilePath();
    const stat = await fs.lstatAsync(resolvPath).catch(() => null);
    if (stat && stat.isFile() && await fs.readFileAsync(resolvPath, {encoding: "utf8"}).catch(() => null) === content)
      return;
    await util.writeFileAtomic(resolvPath, content);
  }

  // links the resolv.conf of the active WAN, or a tentative one while no WAN is active, true if the upstream changed
  async _linkWANResolvConf(routingPlugin) {
    const wanIntfPlugins = routingPlugin.getActiveWANPlugins();
    const inUseWanIntfPlugins = routingPlugin.getInUseWANPlugins() || [];
    let intfPlugin = null;
    if (wanIntfPlugins && wanIntfPlugins.length > 0) {
      // an active WAN waiting for its nameservers beats any WAN without a carrier: they are written
      // into the linked resolv.conf in place, while any other link is only redone on a later reapply
      // and can leave dnsmasq on a dead resolver for good. Otherwise borrow, only from a WAN with a
      // carrier. An active WAN without a carrier but with nameservers is still kept before
      // borrowing, so this never overrides the primary/standby choice routing has made
      const borrowable = (plugins) => plugins.filter(p => !this._isStandbyBackup(routingPlugin, p));
      intfPlugin = await this._findWANWithNameservers(wanIntfPlugins, true)
        || await this._findWANAwaitingNameservers(wanIntfPlugins)
        || await this._findWANWithNameservers(wanIntfPlugins, false)
        || await this._findWANWithNameservers(borrowable(inUseWanIntfPlugins), true)
        || await this._findWANWithNameservers(borrowable(routingPlugin.getAllWANPlugins() || []), true)
        || wanIntfPlugins[0];
    } else if (inUseWanIntfPlugins.length > 0) {
      // use first connected WAN's name server as tentative upstream DNS nameserver, else any WAN's: a Wi-Fi WAN between
      // uplinks is not in use, while its resolv.conf already has the new uplink's nameservers
      intfPlugin = await this._findTentativeWAN([inUseWanIntfPlugins, routingPlugin.getAllWANPlugins() || []]);
      if (!intfPlugin) {
        this.log.error(`No connected WAN is found for dns ${this.name}, DNS is temporarily unavailable`);
        return this._removeResolv();
      }
    } else {
      // use primary WAN's name server as tentative upstream DNS nameserver if no active WAN is available
      intfPlugin = await this._findTentativeWAN([routingPlugin.getAllWANPlugins() || []]) || routingPlugin.getPrimaryWANPlugin();
      if (!intfPlugin) {
        this.log.error(`No active WAN is found for dns ${this.name}, DNS is temporarily unavailable`);
        return this._removeResolv();
      }
      this.log.error(`No active WAN is found for dns ${this.name}, tentatively choosing the WAN ${intfPlugin.name}`);
    }
    return this._replaceResolvLink(r.getInterfaceResolvConfPath(intfPlugin.name));
  }

  // true if there was an upstream
  async _removeResolv() {
    return fs.unlinkAsync(this._getResolvFilePath()).then(() => true).catch(() => false);
  }

  // the upstream of the instance, true if dnsmasq has to restart for it: a link to another WAN's resolv.conf, whose mtime
  // may not differ from the one dnsmasq last read, or none at all. Nameservers written in place are picked up by its poll
  async _applyResolv(routingPluginName) {
    if (this.networkConfig.nameservers || this.networkConfig.dns6Servers) {
      let dnsservers = this.networkConfig.nameservers || [];
      dnsservers = dnsservers.filter(i => new Address4(i).isValid());
      if (this.networkConfig.dns6Servers && _.isArray(this.networkConfig.dns6Servers))
        dnsservers = dnsservers.concat(this.networkConfig.dns6Servers.filter(i => new Address6(i).isValid()));
      if (dnsservers.length == 0) {
        this.fatal("Cannot find valid dns options for", this.name);
        return false;
      }
      this.log.info("write dns conf file", this.name, dnsservers);
      const nameservers = _.uniq(dnsservers).map((n) => `nameserver ${n}`).join("\n") + "\n";
      await this._replaceResolvContent(nameservers);
      return false;
    }
    if (this.networkConfig.useNameserversFromWAN) {
      const routingPlugin = (routingPluginName && pl.getPluginInstance("routing", routingPluginName)) || pl.getPluginInstance("routing", "global");
      if (routingPlugin) {
        this.subscribeChangeFrom(routingPlugin);
        return this._linkWANResolvConf(routingPlugin);
      }
      this.fatal(`Cannot find routing plugin for ${this.name}`);
      return false;
    }
    return this._removeResolv();
  }

  // true if dnsmasq has to restart for the conf or its upstream
  async writeDNSConfFile() {
    let content = await fs.readFileAsync(dnsConfTemplate, {encoding: "utf8"});
    content = content.replace(/%INTERFACE%/g, this.name);
    content = content.replace(/%INTERFACE_UUID%/g, this._intfUuid);
    const confPath = this._getConfFilePath();
    let restart = false;
    if (await fs.readFileAsync(confPath, {encoding: "utf8"}).catch(() => null) !== content) {
      await fs.writeFileAsync(confPath, content);
      restart = true;
    }
    if (await this._applyResolv(this.name))
      restart = true;
    return restart;
  }

  async applyDefaultResolvConf() {
    await this._applyResolv();
    if (await fs.readlinkAsync("/etc/resolv.conf").catch(() => null) === this._getResolvFilePath())
      return;
    await execFile("sudo", ["rm", "-f", "/etc/resolv.conf"]);
    await execFile("sudo", ["ln", "-s", this._getResolvFilePath(), "/etc/resolv.conf"]);
  }

  // dnsmasq binds the addresses of its interface at start, a recreated interface or other addresses need a restart. The
  // first apply in this process does not know what the running dnsmasq bound to. true if it changed
  _updateBindState(ifindex, state) {
    const sorted = (v) => _.isArray(v) ? [...v].sort() : v;
    const bindState = JSON.stringify({ifindex, ip4: sorted(state.ip4), ip4s: sorted(state.ip4s), ip6: sorted(state.ip6)});
    const changed = this._bindState !== bindState;
    this._bindState = bindState;
    return changed;
  }

  // the pid of the dnsmasq running this instance's conf, null if none, e.g. firerouter_dns is not started after a boot
  async _getInstancePid() {
    const pid = await fs.readFileAsync(`${r.getRuntimeFolder()}/dnsmasq/dnsmasq.${this.name}.pid`, {encoding: "utf8"}).then(c => c.trim()).catch(() => null);
    const cmdline = pid && /^\d+$/.test(pid) && await fs.readFileAsync(`/proc/${pid}/cmdline`, {encoding: "utf8"}).catch(() => null);
    return cmdline && cmdline.includes(this._getConfFilePath()) ? pid : null;
  }

  // stops this instance's dnsmasq, the launcher starts it again. false if it was not running or the kill failed
  async _killInstancePid() {
    const pid = await this._getInstancePid();
    if (!pid)
      return false;
    return execFile("sudo", ["kill", pid]).then(() => true).catch(() => false);
  }

  // the listeners on port 53 as [{addr, pids}], null if ss failed
  async _getDnsListeners() {
    // no -H: older iproute2 does not have it, the header line is skipped below
    const stdout = await execFile("sudo", ["ss", "-lntup", "sport = :53"], {encoding: "utf8"}).then(result => result.stdout).catch((err) => {
      this.log.warn("Failed to list the listeners on port 53", err.message);
      return null;
    });
    if (stdout === null)
      return null;
    // tcp and udp of one address are one listener
    const pidsOf = {};
    for (const line of stdout.split("\n").filter(l => /^\s*(tcp|udp)/.test(l))) {
      const local = line.trim().split(/\s+/)[4];
      const addr6 = local && new Address6(local.slice(0, local.lastIndexOf(":")).replace(/^\[|\]$/g, "").replace(/%.*$/, ""));
      if (addr6 && addr6.isValid())
        pidsOf[addr6.correctForm()] = _.union(pidsOf[addr6.correctForm()], (line.match(/pid=\d+/g) || []).map(m => m.slice(4)));
    }
    return Object.keys(pidsOf).map(addr => ({addr, pids: pidsOf[addr]}));
  }

  // A socket outlives the address it is bound to, so the dnsmasq of a LAN that gave up the address keeps listening on it.
  // Stops that dnsmasq, the launcher starts it again without the address, and waits for the socket to go.
  async _releaseStaleSiblingListeners(ip6s) {
    const own = new Set(ip6s.map(a => new Address6(a.split("/")[0])).filter(a => a.isValid()).map(a => a.correctForm()));
    const listeners = await this._getDnsListeners();
    if (!listeners)
      return;
    const ownPid = await this._getInstancePid();
    const siblings = Object.values(pl.getPluginInstances("dns") || {}).filter(i => i !== this && i.name !== "default");
    const released = [];
    const stopped = new Set();
    for (const {addr, pids} of listeners.filter(l => own.has(l.addr) && !l.pids.includes(ownPid))) {
      let sibling = null;
      for (const candidate of siblings) {
        const pid = await candidate._getInstancePid();
        if (pid && pids.includes(pid))
          sibling = candidate;
      }
      if (!sibling) {
        this.log.warn(`${addr} is listened on by pid ${pids.join()}, which is no dnsmasq of ours, ${this.name} may fail to bind it`);
        continue;
      }
      const siblingIntf = pl.getPluginInstance("interface", sibling.name);
      const siblingAddrs = siblingIntf && await siblingIntf.getIPv6Addresses();
      if (!siblingAddrs || siblingAddrs.some(a => a.split("/")[0] === addr)) {
        this.log.warn(`${addr} may still be on ${sibling.name}, ${this.name} may fail to bind it`);
        continue;
      }
      if (stopped.has(sibling.name) || await sibling._killInstancePid()) {
        stopped.add(sibling.name);
        // the launcher starts it again on the addresses its bridge has now, forget what it was applied with so the
        // next apply restarts it when the address is given back, even if the set is then the same as it was
        sibling._bindState = null;
        released.push({addr, pids, name: sibling.name, killedAt: Date.now()});
      }
    }
    for (const {addr, pids, name, killedAt} of released) {
      let gone = false;
      let unverified = false;
      for (let i = 0; i < RELEASE_POLLS && !gone; i++) {
        await Promise.delay(RELEASE_POLL_INTERVAL_MS);
        const now = await this._getDnsListeners();
        unverified = !now;
        gone = unverified || !now.some(l => l.addr === addr && l.pids.some(pid => pids.includes(pid)));
      }
      const waited = Date.now() - killedAt;
      if (unverified)
        this.log.info(`Stopped dnsmasq of ${name}, which no longer has ${addr}, ss failed so its socket was not checked after ${waited}ms`);
      else if (gone)
        this.log.info(`Stopped dnsmasq of ${name}, which no longer has ${addr}, and its socket was gone after ${waited}ms`);
      else
        this.log.warn(`Stopped dnsmasq of ${name}, which no longer has ${addr}, but its socket was still there after ${waited}ms`);
    }
  }

  // the launcher starts a stopped instance again with its current conf, an instance it does not run needs a restart of all
  async _restartInstance() {
    if (await this._killInstancePid()) {
      this.log.info(`Restarted dnsmasq of ${this.name}`);
      return;
    }
    this._restartService();
  }

  // stops an instance whose conf is removed
  async _removeConf() {
    const removed = await fs.unlinkAsync(this._getConfFilePath()).then(() => true).catch(() => false);
    await this._removeResolv();
    if (removed)
      this._restartService();
  }

  _restartService() {
    DNSPlugin.scheduleRestartService();
  }

  static scheduleRestartService() {
    if (!_restartTask) {
      _restartTask = setTimeout(() => {
        exec("sudo systemctl stop firerouter_dns; sudo systemctl start firerouter_dns").catch((err) => {
          log.warn("Failed to restart firerouter_dns", err.message);
        });
        _restartTask = null;
      }, 5000);
    }
  }

  async apply() {
    if (this.name === "default") {
      await this.applyDefaultResolvConf();
      return;
    }
    const intfPlugin = pl.getPluginInstance("interface", this.name);
    if (!intfPlugin) {
      this.log.error(`Cannot find interface plugin for ${this.name}`);
      await this._removeConf();
      return;
    }
    this._intfUuid = intfPlugin.networkConfig && intfPlugin.networkConfig.meta && intfPlugin.networkConfig.meta.uuid;
    if (!this._intfUuid) {
      await this._removeConf();
      this.fatal(`Cannot find interface uuid for ${this.name}`);
    }
    this.subscribeChangeFrom(intfPlugin);
    if (await intfPlugin.isInterfacePresent() === false) {
      this.log.warn(`Interface ${this.name} is not present yet`);
      await this._removeConf();
      return;
    }
    if (!intfPlugin.networkConfig.enabled) {
      this.log.warn(`Interface ${this.name} is not enabled`);
      await this._removeConf();
      return;
    }
    const state = await intfPlugin.state();
    if (!state || (!state.ip4 && !state.ip6)) {
      this.log.warn(`Interface ${this.name} does not have IPv4 or IPv6 address`);
      await this._removeConf();
      return;
    }
    await this.prepareEnvironment();
    const confExisted = await fs.accessAsync(this._getConfFilePath(), fs.constants.F_OK).then(() => true).catch(() => false);
    const ifindex = await fs.readFileAsync(`/sys/class/net/${this.name}/ifindex`, {encoding: "utf8"}).then(c => c.trim()).catch(() => null);
    const bindChanged = this._updateBindState(ifindex, state);
    if (await this.writeDNSConfFile() || bindChanged) {
      if (confExisted) {
        await this._releaseStaleSiblingListeners(state.ip6 || []);
        await this._restartInstance();
      } else
        this._restartService();
    } else if (!await this._getInstancePid()) {
      // an unchanged conf from before a boot, or a stopped firerouter_dns
      this._restartService();
    }
  }

  onEvent(e) {
    if (!event.isLoggingSuppressed(e))
      this.log.info(`Received event on ${this.name}`, e);
    const eventType = event.getEventType(e);
    switch (eventType) {
      case event.EVENT_WAN_SWITCHED:
      case event.EVENT_DNS6_CHANGE:
      case event.EVENT_IP_CHANGE: {
        this._reapplyNeeded = true;
        pl.scheduleReapply();
        break;
      }
      default:
    }
  }
}

module.exports = DNSPlugin;
