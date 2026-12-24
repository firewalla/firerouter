/*    Copyright 2026 Firewalla Inc.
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

const { execFile } = require('child-process-promise');
const fsp = require('fs').promises;
const _ = require('lodash');
const pl = require('../plugins/plugin_loader.js');
const platformLoader = require('../platform/PlatformLoader.js');
const { getRestarter } = require('../util/service_restarter.js');
const util = require('../util/util.js');

// one that fails on start is restarted by systemd or its launcher within seconds, so this long up means it started
const STABLE_SEC = 10;
const CLK_TCK = 100; // USER_HZ, the unit of a process start time in /proc/<pid>/stat

// whether the LAN services FireRouter runs (DHCP, DNS, hostapd) are up after a config change
class ServiceStatus {
  async _uptime() {
    return parseFloat((await fsp.readFile("/proc/uptime", {encoding: "utf8"})).split(" ")[0]);
  }

  // seconds after boot the process started, null if it is gone
  async _processStartSec(pid) {
    const stat = await fsp.readFile(`/proc/${pid}/stat`, {encoding: "utf8"}).catch(() => null);
    if (!stat)
      return null;
    // the command name in parentheses may hold spaces, the fields after it start with the 3rd, the start time is the 22nd
    const fields = stat.substring(stat.lastIndexOf(")") + 2).split(" ");
    return Number(fields[19]) / CLK_TCK;
  }

  async _hostapdUnits() {
    const {stdout} = await execFile("systemctl", ["list-units", "--all", "--plain", "--no-legend", "--no-pager", "firerouter_hostapd@*"]);
    return _.uniq(stdout.split("\n").map(line => (line.match(/(firerouter_hostapd@\S+)\.service/) || [])[1]).filter(Boolean));
  }

  // {state, activeSec} of each unit, activeSec only while it is active
  async _unitStates(units, now) {
    const {stdout} = await execFile("systemctl", ["show", "-p", "Id,ActiveState,ActiveEnterTimestampMonotonic", ...units.map(u => `${u}.service`)]);
    const states = {};
    for (const block of stdout.split("\n\n")) {
      const props = {};
      for (const line of block.split("\n")) {
        const i = line.indexOf("=");
        if (i > 0)
          props[line.substring(0, i)] = line.substring(i + 1);
      }
      if (!props.Id)
        continue;
      const state = {state: props.ActiveState};
      if (props.ActiveState === "active")
        state.activeSec = Math.max(0, Math.floor(now - Number(props.ActiveEnterTimestampMonotonic) / 1000000));
      states[props.Id.replace(/\.service$/, "")] = state;
    }
    return states;
  }

  // ignorePausedAP: an AP band paused for the uplink is not waited for
  _pending(options) {
    const platform = platformLoader.getPlatform();
    return pl.isApplyInProgress() || pl.isReapplyPending() || getRestarter("firerouter_dhcp").isPending()
      || getRestarter("firerouter_dns").isPending() || platform.isHostapdRestartPending() || (!options.ignorePausedAP && platform.isAPPaused());
  }

  // changes when an apply or a restart starts, so a sample taken across one is not trusted
  _activity() {
    return [pl.getLastAppliedTimestamp(), getRestarter("firerouter_dhcp").started, getRestarter("firerouter_dns").started];
  }

  _entry(name, state, required) {
    const healthy = state.state === "active" ? state.activeSec >= STABLE_SEC : state.state === "inactive" && !required;
    return Object.assign({name}, state, {healthy});
  }

  // ok: no apply or service restart is pending and every service has stayed up, or is stopped where nothing needs it
  async getStatus(options = {}) {
    const pendingBefore = this._pending(options);
    const activityBefore = this._activity();
    const now = await this._uptime();
    // the launcher unit stays active while one of its dnsmasq instances fails, so each instance is checked by its process
    const dnsProcesses = [];
    for (const instance of Object.values(pl.getPluginInstances("dns") || {})) {
      const proc = await instance.getServiceProcess();
      if (proc)
        dnsProcesses.push(Object.assign({name: `firerouter_dns:${instance.name}`}, proc));
    }
    const dhcpRequired = !_.isEmpty(pl.getPluginInstances("dhcp")) || !_.isEmpty(pl.getPluginInstances("dhcp6"));
    const requiredHostapdUnits = platformLoader.getPlatform().getRequiredHostapdUnits();
    const hostapdUnits = _.union(await this._hostapdUnits(), requiredHostapdUnits);
    const units = await this._unitStates(["firerouter_dhcp", "firerouter_dns", ...hostapdUnits], now);

    const services = [
      this._entry("firerouter_dhcp", units.firerouter_dhcp, dhcpRequired),
      this._entry("firerouter_dns", units.firerouter_dns, dnsProcesses.length > 0)
    ];
    // the shared DHCP unit stays up while it serves no conf for a LAN whose interface was missing at apply
    for (const category of ["dhcp", "dhcp6"]) {
      for (const instance of Object.values(pl.getPluginInstances(category) || {})) {
        const conf = await instance.getServiceConf();
        if (conf)
          services.push(this._entry(`firerouter_${category}:${instance.name}`, conf.configured ? units.firerouter_dhcp : {state: "inactive"}, true));
      }
    }
    for (const proc of dnsProcesses) {
      const startSec = proc.pid ? await this._processStartSec(proc.pid) : null;
      services.push(this._entry(proc.name, startSec !== null ? {state: "active", activeSec: Math.max(0, Math.floor(now - startSec))} : {state: "inactive"}, true));
    }
    // a stopped hostapd the config does not need is a radio or band with nothing to serve
    for (const unit of hostapdUnits)
      services.push(this._entry(unit, units[unit], requiredHostapdUnits.includes(unit)));

    const pending = pendingBefore || this._pending(options) || !_.isEqual(activityBefore, this._activity());
    return {ok: !pending && services.every(s => s.healthy), pending, services};
  }

  // polls until ok or the timeout; returns what is still not up, empty once ok
  async waitUntilOk(timeout, options = {}) {
    // monotonic, as the clock may be stepped once the network is back
    const nowMs = () => { const [sec, ns] = process.hrtime(); return sec * 1000 + ns / 1000000; };
    const deadline = nowMs() + timeout;
    while (true) {
      const status = await this.getStatus(options).catch((err) => ({ok: false, error: err.message, services: []}));
      if (status.ok)
        return [];
      if (nowMs() >= deadline) {
        const problems = status.services.filter(s => !s.healthy).map(s => `service ${s.name} is ${s.state}${s.state === "active" ? ` for only ${s.activeSec}s` : ""}`);
        if (status.error)
          problems.push(`service status unavailable: ${status.error}`);
        else if (status.pending)
          problems.push("a config apply or service restart is still pending");
        return problems;
      }
      await util.delay(2000);
    }
  }
}

module.exports = new ServiceStatus();
