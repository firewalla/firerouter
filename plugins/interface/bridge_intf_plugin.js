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

const InterfaceBasePlugin = require('./intf_base_plugin.js');
const { execFile } = require('child-process-promise');
const { spawn } = require('child_process');
const pl = require('../plugin_loader.js');
const fsp = require('fs').promises;
const _ = require('lodash');
const util = require('../../util/util.js');
const era = require('../../event/EventRequestApi.js');
const EventConstants = require('../../event/EventConstants.js');
const platform = require('../../platform/PlatformLoader.js').getPlatform();

const SEED_INTF = 'eth0';

const mstpctl = (...args) => execFile("sudo", [`${platform.getBinaryPath()}/mstpctl`, ...args]);

// by name only; BridgePortStateSync.getPhysicalIntf checks sysfs, which a WDS station
// interface (<ap>.staN) does not pass
const isVlanPort = (name) => name.includes('.');

class BridgeInterfacePlugin extends InterfaceBasePlugin {

  // every member is a VLAN sub-interface: such a bridge never runs STP
  isVlanBridge() {
    return this.networkConfig.intf.every(isVlanPort);
  }

  isFlushNeeded(newConfig) {
    // flush is needed if attributes other than stp are changed
    const noFlushKeys = ["stp", "vlanFiltering"];
    const c1 = _.pick(this.networkConfig, Object.keys(this.networkConfig).filter(k => !noFlushKeys.includes(k)));
    const c2 = _.pick(newConfig, Object.keys(newConfig).filter(k => !noFlushKeys.includes(k)));
    return !_.isEqual(c1, c2);
  }

  async flush() {
    if (this._stateSync) {
      await this._stateSync.stopMonitor();
      if (!this.isVlanBridge()) {
        for (const physicalIntf of this.networkConfig.intf)
          await BridgePortStateSync.applyVlanPortStates(physicalIntf, 3, this.log).catch(() => {});
      }
    }
    await super.flush();
    if (this.networkConfig && this.networkConfig.enabled) {
      await execFile("sudo", ["ip", "link", "set", "dev", this.name, "down"]).catch((err) => {});
      await execFile("sudo", ["brctl", "stp", this.name, "off"]).catch((err) => {});
      await execFile("sudo", ["brctl", "delbr", this.name]).catch((err) => {});
    }
  }

  async createInterface() {
    const presentInterfaces = [];
    for (const intf of this.networkConfig.intf) {
      await execFile("sudo", ["ip", "addr", "flush", "dev", intf]).catch((err) => {});
      const intfPlugin = pl.getPluginInstance("interface", intf);
      if (intfPlugin) {
        // this is useful if it is a passthrough bridge
        this.subscribeChangeFrom(intfPlugin);
        if (await intfPlugin.isInterfacePresent() === false) {
          this.log.warn(`Interface ${intf} is not present yet`);
          continue;
        }
        presentInterfaces.push(intf);
      } else {
        this.fatal(`Lower interface plugin not found ${intf}`);
      }
    }

    await execFile("sudo", ["brctl", "addbr", this.name]).catch((err) => {
      this.log.debug(`Failed to create bridge interface ${this.name}`, err.message);
    });

    if (this.networkConfig.vlanFiltering) {
      await execFile("sudo", ["ip", "link", "set", "dev", this.name, "type", "bridge", "vlan_default_pvid", "1"]).catch((err) => {
        this.log.error(`Failed to set default PVID on ${this.name}`, err.message);
      });
      await execFile("sudo", ["ip", "link", "set", "dev", this.name, "type", "bridge", "vlan_filtering", "1"]).catch((err) => {
        this.log.error(`Failed to enable VLAN filtering on ${this.name}`, err.message);
      });
    } else {
      await execFile("sudo", ["ip", "link", "set", "dev", this.name, "type", "bridge", "vlan_filtering", "0"]).catch((err) => {
        this.log.error(`Failed to disable VLAN filtering on ${this.name}`, err.message);
      });
    }

    const isVlanBridge = this.isVlanBridge();
    const runsStp = this.networkConfig.intf.length > 1 && !isVlanBridge && this.networkConfig.stp !== false;
    if (this.networkConfig.intf.length > 1 && !isVlanBridge) {
      // start mstpd if not already running; no-op if already active
      await execFile("sudo", ["systemctl", "start", "firerouter_mstpd"]).catch((err) => {
        this.log.warn(`Failed to start mstpd service`, err.message);
      });
      if (this.networkConfig.stp !== false) {
        // toggling on a running bridge makes mstpd recreate it with its ports present, which resets the
        // tree state and sends BPDUs at the default priority
        if (!await this.isStpRunning()) {
          // a bridge left at stp_state=1 (kernel STP) by a previous firerouter version would silently stay at 1 
          // instead of transitioning to stp_state=2 (BR_USER_STP).
          await execFile("sudo", ["brctl", "stp", this.name, "off"]).catch((err) => {});
          // brctl stp on causes the kernel to invoke /sbin/bridge-stp, which calls mstpctl addbridge
          // and returns exit 0, so the kernel automatically sets stp_state=2 (BR_USER_STP).
          await execFile("sudo", ["brctl", "stp", this.name, "on"]).catch((err) => {
            this.log.error(`Failed to enable STP on ${this.name}`, err.message);
          });
        }
        // priority 0 is the only one no other bridge can beat on priority alone, so the box stays root
        await mstpctl("settreeprio", this.name, "0", "0").catch((err) => {
          this.log.warn(`Failed to set STP priority on ${this.name}`, err.message);
        });
        if (!this._stateSync)
          this._stateSync = new BridgePortStateSync(this.name, this.log);
        await this._stateSync.startMonitor(this.networkConfig.intf);
      } else {
        // brctl stp off invokes /sbin/bridge-stp stop → mstpctl delbridge, stp_state=0
        await execFile("sudo", ["brctl", "stp", this.name, "off"]).catch((err) => {});
        if (this._stateSync)
          await this._stateSync.stopMonitor();
        // STP is no longer controlling port states; reset VLAN ports to forwarding
        for (const physicalIntf of this.networkConfig.intf)
          await BridgePortStateSync.applyVlanPortStates(physicalIntf, 3, this.log).catch(() => {});
      }
    } else {
      // VLAN bridges should always have STP disabled; clear any stale kernel STP state
      await execFile("sudo", ["brctl", "stp", this.name, "off"]).catch((err) => {});
    }

    const existingIntf = await fsp.readdir(`/sys/class/net/${this.name}/brif`);
    for (const intf of existingIntf) {
      if (!presentInterfaces.includes(intf)) {
        await execFile("sudo", ["brctl", "delif", this.name, intf]).catch((err) => {
          this.log.error(`Failed to remove interface ${intf} from bridge ${this.name}`, err.message);
        });
      }
    }

    if (presentInterfaces.length > 0)
      // add interfaces one at a time. Otherwise, if one interface cannot be added to bridge, the interfaces behind it will be skipped
      for (const iface of presentInterfaces) {
        if (existingIntf.includes(iface))
          continue;
        const addIface = () => execFile("sudo", ["brctl", "addif", this.name, iface]).then(() => true, (err) => {
          this.log.error(`Failed to add interface ${iface} to bridge ${this.name}`, err.message);
          return false;
        });
        if (runsStp && isVlanPort(iface))
          await this._stateSync.addVlanPort(iface, addIface);
        else
          await addIface();
      }

    // prevent port state from being reset by a later ifup.
    if (this.networkConfig.enabled)
      await execFile("sudo", ["ip", "link", "set", "dev", this.name, "up"]).catch((err) => {
        this.log.error(`Failed to bring up bridge interface ${this.name}`, err.message);
      });

    if (isVlanBridge) {
      if (!this._stateSync)
        this._stateSync = new BridgePortStateSync(this.name, this.log);
      await this._stateSync.syncInitialPortStates(this.networkConfig.intf);
    }

    return true;
  }

  // true only if the kernel hands the bridge to mstpd (stp_state=2) and mstpd has it enabled; any failed read is false
  async isStpRunning() {
    if (await this._getSysFSClassNetValueOf(this.name, "bridge/stp_state") !== "2")
      return false;
    const result = await mstpctl("showbridge", this.name, "enabled").catch(() => null);
    return result !== null && result.stdout.trim() === "yes";
  }

  getDefaultMTU() {
    return 1500;
  }

  async getSubIntfs() {
    // return runtime lower interfaces from sysfs brif directory, the effective config may be different from the frcc config due to integrated AP config
    const brifs = await fsp.readdir(`/sys/class/net/${this.name}/brif`).catch((err) => {
      this.log.error(`Failed to read brif of bridge ${this.name}`, err.message);
      return null;
    });
    return brifs;
  }

  isEthernetBasedInterface() {
    return true;
  }

  async resetHardwareAddress() {
    const members = await fsp.readdir(`/sys/class/net/${this.name}/brif`).catch(() => null);
    if (members === null)
      return;

    if (members.length > 0) {
      const memberMacs = [];
      for (const member of members) {
        const mac = await fsp.readFile(`/sys/class/net/${member}/address`, 'utf8')
          .then(s => s.trim().toUpperCase()).catch(() => null);
        if (mac)
          memberMacs.push(mac);
      }
      if (memberMacs.length === 0)
        return;
      memberMacs.sort();
      await platform.setHardwareAddress(this.name, memberMacs[0]);
      return;
    }

    const seedMac = await platform.getPermanentMac(SEED_INTF);
    if (!seedMac) {
      this.log.warn(`Failed to get permanent MAC of ${SEED_INTF}, cannot derive a deterministic MAC for empty bridge ${this.name}`);
      return;
    }
    const mac = util.generateDeterministicMacAddress(`${seedMac}:${this.name}`);
    await platform.setHardwareAddress(this.name, mac);
  }

  async state() {
    const s = await super.state();
    s.stpPorts = await this.getStpPortStatus();
    return s;
  }

  // Live STP role/state per member port, e.g. { eth0: {role: "designated", state: "forwarding"} }.
  // null for single-port bridges, VLAN sub-bridges, and bridges with stp explicitly disabled —
  // none of those run mstpd, so there is no STP status to report.
  async getStpPortStatus() {
    if (this.networkConfig.intf.length <= 1 || this.isVlanBridge() || this.networkConfig.stp === false)
      return null;
    const result = await mstpctl("showportdetail", this.name).catch((err) => {
      this.log.warn(`Failed to get mstp port status on ${this.name}`, err.message);
      return null;
    });
    return result ? BridgeInterfacePlugin.parseStpPortDetail(result.stdout) : null;
  }

  // Parses `mstpctl showportdetail <bridge>` output into { <port>: {role, state} }.
  // Each port's block starts with a "<bridge>:<port> CIST info" header line; role/state are
  // always the last token on their respective line ("... role  Designated", "... state  forwarding").
  static parseStpPortDetail(output) {
    const result = {};
    let currentPort = null;
    for (const line of (output || '').split('\n')) {
      const header = line.match(/^\S+:(\S+)\s+CIST info\s*$/);
      if (header) {
        currentPort = header[1];
        result[currentPort] = {};
        continue;
      }
      if (!currentPort) continue;
      const roleMatch = line.match(/\brole\s+(\S+)\s*$/);
      if (roleMatch) result[currentPort].role = roleMatch[1].toLowerCase();
      const stateMatch = line.match(/\bstate\s+(\S+)\s*$/);
      if (stateMatch) result[currentPort].state = stateMatch[1].toLowerCase();
    }
    return result;
  }

  static async preparePlugin() {
    await super.preparePlugin();
    const r = require('../../util/firerouter.js');
    await execFile("sudo", ["cp", "-f", `${r.getFireRouterHome()}/scripts/firerouter_mstpd.service`, "/etc/systemd/system/"]);
    await execFile("sudo", ["install", "-m", "755", `${r.getFireRouterHome()}/scripts/bridge-stp.sh`, "/sbin/bridge-stp"]);
  }
}

module.exports = BridgeInterfacePlugin;

class BridgePortStateSync {
  constructor(bridgeName, log) {
    this._bridgeName = bridgeName;
    this._log = log;
    this._monitorProcess = null;
    this._pendingStates = new Map();
    this._runningIntfs = new Set();
    this._runLoopPromises = new Map();
    // last STP state seen per port, as the event's state name
    this._lastStates = new Map();
    // ts of the last change published per port
    this._lastTs = new Map();
    // last state actually published per port, and discarding lines still waiting to be confirmed
    this._reportedStates = new Map();
    this._pendingBlocks = new Map();
    this._warnedStates = new Set();
    // ports configured as edge or BPDU-filtered since they joined the bridge, each with its write
    this._edgePorts = new Map();
  }

  // Kill the bridge monitor link subprocess and wait for any in-flight apply to finish, so that
  // once this resolves, the caller's own state changes are guaranteed to land last.
  async stopMonitor() {
    if (this._monitorProcess) {
      this._monitorProcess.kill();
      this._monitorProcess = null;
    }
    this._pendingStates.clear();
    this._lastStates.clear();
    this._lastTs.clear();
    this._reportedStates.clear();
    for (const pending of this._pendingBlocks.values()) clearTimeout(pending.timer);
    this._pendingBlocks.clear();
    this._warnedStates.clear();
    // a bridge recreated after this has lost its per-port edge and filter settings
    this._edgePorts.clear();
    await Promise.all(this._runLoopPromises.values());
  }

  // Watch `bridge monitor link` for port state changes, then sync current native bridge port states to VLAN ports.
  async startMonitor(memberIntfs) {
    await this.stopMonitor();
    const proc = spawn('bridge', ['monitor', 'link'], { stdio: ['ignore', 'pipe', 'ignore'] });
    this._monitorProcess = proc;
    let buf = '';
    proc.stdout.on('data', (chunk) => {
      if (this._monitorProcess !== proc) return;
      buf += chunk.toString();
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) this._handleLine(line);
    });
    proc.on('exit', (code, signal) => {
      if (this._monitorProcess === proc) {
        this._log.warn(`bridge monitor link exited (code=${code} signal=${signal}); port state sync paused until next apply`);
        this._monitorProcess = null;
      }
    });
    proc.on('error', (err) => {
      this._log.warn(`bridge monitor link error`, err.message);
    });
    for (const physicalIntf of memberIntfs) {
      const state = await BridgePortStateSync.readBrifState(this._bridgeName, physicalIntf);
      if (state !== undefined) {
        // a port already in the bridge gets no port-up line, e.g. the bridge is kept across an apply
        this._setEdgeOnce(physicalIntf, isVlanPort(physicalIntf));
        // never over a line handled while the read was pending
        if (!this._lastStates.has(physicalIntf)) {
          const word = Object.keys(BridgePortStateSync.STATE_NUMBERS).find(k => BridgePortStateSync.STATE_NUMBERS[k] === state);
          this._publishPortState(physicalIntf, state, word);
        }
        this._scheduleApply(physicalIntf, state);
      }
    }
    // bounded wait: the monitor is already live at this point, so a physical interface that keeps
    // flapping would keep its _runLoop (and this wait) alive indefinitely otherwise
    const settled = await Promise.race([
      Promise.all(this._runLoopPromises.values()).then(() => true),
      new Promise(resolve => setTimeout(() => resolve(false), BridgePortStateSync.INITIAL_SYNC_TIMEOUT_MS))
    ]);
    if (!settled)
      this._log.warn(`startMonitor: initial VLAN port state sync did not settle within ${BridgePortStateSync.INITIAL_SYNC_TIMEOUT_MS}ms, possibly due to flapping; continuing`);
  }

  // Set each VLAN sub-interface's bridge port state to match its physical interface's current native bridge state.
  async syncInitialPortStates(vlanIntfs) {
    for (const vlanIntf of vlanIntfs) {
      const physicalIntf = await BridgePortStateSync.getPhysicalIntf(vlanIntf);
      if (!physicalIntf) continue;
      const state = await BridgePortStateSync.getNativeBridgePortState(physicalIntf);
      if (state === undefined) continue;
      const targetState = (state === null || state === 3) ? 'forwarding' : 'disabled';
      await execFile("sudo", ["bridge", "link", "set", "dev", vlanIntf, "state", targetState])
        .catch(err => this._log.debug(`syncInitialPortStates: bridge link set failed for ${vlanIntf}`, err.message));
    }
  }

  _handleLine(line) {
    const masterMatch = line.match(/master\s+(\S+)/);
    if (!masterMatch) {
      // a port that left the bridge, e.g. an AP interface hostapd removed, has lost its per-port settings in mstpd
      const detached = line.match(/^\s*(?:Deleted\s+)?\d+:\s+(\S+?)(?:\s+state\s+\S+)?\s*(?:@\S+)?\s*:/);
      if (detached)
        this._edgePorts.delete(detached[1]);
      return;
    }
    // some iproute2 builds (e.g. on gold) print "4: eth0.100 state UP @eth0: ..."; only this bridge's lines are read
    // that way, so another bridge's VLAN port is not mirrored on gold
    const own = masterMatch[1] === this._bridgeName;
    const intfMatch = line.match(own
      ? /^\s*\d+:\s+(\S+?)(?:\s+state\s+\S+)?\s*(?:@\S+)?\s*:/
      : /^\s*\d+:\s+(\S+?)(?:\s+state\s+\S+)?(?:@\S+)?\s*:/);
    if (!intfMatch) return;
    const ifName = intfMatch[1];
    if (!own) {
      // correct vlan port state if it drifts.
      const vlanMatch = ifName.match(/^(.+)\.\d+$/);
      if (!vlanMatch) return;
      const physicalIntf = vlanMatch[1];
      const proc = this._monitorProcess;
      BridgePortStateSync.getNativeBridgePortState(physicalIntf).then(state => {
        if (this._monitorProcess !== proc) return;
        if (state !== undefined && state !== null) this._scheduleApply(physicalIntf, state);
      });
      return;
    }
    const physicalIntf = ifName;
    // look for the STP port state only after "master <bridge>" — the ifname may carry its own
    // unrelated "state <ADMIN-STATE>" token earlier in the line (see intfMatch above).
    const afterMaster = line.slice(masterMatch.index + masterMatch[0].length);
    const stateMatch = afterMaster.match(/\bstate\s+(\w+)/);
    if (!stateMatch) return;
    const stateNum = BridgePortStateSync.STATE_NUMBERS[stateMatch[1]];
    if (stateNum === undefined) {
      if (!this._warnedStates.has(stateMatch[1])) {
        this._warnedStates.add(stateMatch[1]);
        this._log.warn(`unknown bridge port state "${stateMatch[1]}" on ${this._bridgeName}, ignored`);
      }
      return;
    }
    // here, not in _runLoop: _pendingStates keeps only the last state and would drop the ones in between
    this._publishPortState(physicalIntf, stateNum, stateMatch[1]);
    this._scheduleApply(physicalIntf, stateNum);
    const vlanPort = isVlanPort(physicalIntf);
    if (stateNum === BridgePortStateSync.STATE_NUMBERS.disabled && !vlanPort)
      this._edgePorts.delete(physicalIntf);
    if (vlanPort)
      this._setEdgeOnce(physicalIntf, true);
    else if (stateNum === BridgePortStateSync.STATE_NUMBERS.blocking || stateNum === BridgePortStateSync.STATE_NUMBERS.listening)
      this._setEdgeOnce(physicalIntf);
  }

  // once per port-up, mstpd keeps it until the port leaves the bridge; a write already started is returned as it is
  // vlanOnly: skip the AP check, for ports the caller did not see come up
  _setEdgeOnce(port, vlanOnly = false) {
    const started = this._edgePorts.get(port);
    if (started)
      return started;
    let write;
    // false once the port left the bridge, or joined again and a newer write owns it
    const isCurrent = () => this._edgePorts.get(port) === write;
    write = this._setEdge(port, vlanOnly, isCurrent).catch((err) => {
      if (isCurrent())
        this._edgePorts.delete(port);
      this._log.warn(`Failed to set ${port} as an edge port of ${this._bridgeName}`, err.message);
    });
    this._edgePorts.set(port, write);
    return write;
  }

  // mstpd sends a BPDU as soon as it enables a new port, so the port is held down until its filter is set;
  // it comes up again whatever happens, unless it was down before. add() adds it to the bridge and resolves false if that failed
  async addVlanPort(port, add) {
    // a port the config keeps disabled must stay down; unreadable counts as up
    const flags = await fsp.readFile(`/sys/class/net/${port}/flags`, 'utf8').catch(() => null);
    const wasUp = flags === null || (parseInt(flags, 16) & 1) === 1;
    if (wasUp)
      await execFile("sudo", ["ip", "link", "set", "dev", port, "down"]).catch(() => {});
    try {
      // a port that is not in the bridge has no settings in mstpd, even if this monitor still remembers some
      this._edgePorts.delete(port);
      if (await add())
        await this._setEdgeOnce(port, true);
    } finally {
      if (wasUp)
        await execFile("sudo", ["ip", "link", "set", "dev", port, "up"]).catch((err) => {
          this._log.warn(`Failed to bring ${port} up after it joined ${this._bridgeName}`, err.message);
        });
    }
  }

  async _setEdge(port, vlanOnly, isCurrent) {
    if (await this._setVlanFilter(port, isCurrent) || vlanOnly)
      return;
    await this._setEdgeIfAP(port);
  }

  // VLAN members use their lower physical port's STP state; filter their BPDUs here.
  async _setVlanFilter(port, isCurrent) {
    const lower = await BridgePortStateSync.getPhysicalIntf(port);
    if (!lower)
      return false;
    // mstpd learns of a new port a moment after the kernel, so a failed call is retried with doubling pauses, then thrown;
    // false if the monitor stopped or the port left meanwhile
    const done = await this._retryWhileWanted(port, isCurrent, () => this._setFilterAndEdge(port));
    if (!done)
      return true;
    this._log.info(`Set BPDU filter and edge port of ${port} on ${this._bridgeName} to yes`);
    return true;
  }

  async _retryWhileWanted(port, isCurrent, fn) {
    const proc = this._monitorProcess;
    for (let attempt = 0; ; attempt++) {
      try {
        await fn();
        return true;
      } catch (err) {
        if (attempt === BridgePortStateSync.RETRY_MAX)
          throw err;
      }
      await util.delay(BridgePortStateSync.RETRY_BASE_MS * 2 ** attempt);
      if (this._monitorProcess !== proc) {
        this._log.warn(`Gave up setting the BPDU filter of ${port} on ${this._bridgeName}, the monitor stopped`);
        return false;
      }
      if (!isCurrent())
        return false;
    }
  }

  async _setFilterAndEdge(port) {
    await mstpctl("setportbpdufilter", this._bridgeName, port, "yes");
    await mstpctl("setportadminedge", this._bridgeName, port, "yes");
  }

  // a port of an AP that comes back, e.g. after hostapd was stopped, is not point-to-point, so RSTP takes it for an edge port
  // only after max age (20s) without a BPDU: its associated clients have no LAN meanwhile. The clients of an AP are no bridges,
  // and an edge port that gets a BPDU is a normal port again. A WDS station interface (<ap>.staN) can be a bridge, it is left
  async _setEdgeIfAP(port) {
    if (port.includes(".sta") || !await fsp.access(`/sys/class/net/${port}/phy80211`).then(() => true).catch(() => false))
      return;
    // filtered too, so no BPDU goes out over the air to the clients
    await this._setFilterAndEdge(port);
    this._log.info(`Set ${port} as an edge port of ${this._bridgeName}`);
  }

  // A port seen for the first time publishes its state: the box saves the first message of a key
  // without logging it, so the changes behind it are the ones it logs. After that a change is one message.
  _publishPortState(port, stateNum, kernelWord) {
    const current = BridgePortStateSync.EVENT_STATE_NAMES[stateNum];
    const last = this._lastStates.get(port);
    if (last === current) return;
    this._lastStates.set(port, current);
    // after the port's previous message: the box orders the log by ts, so lines handled in one
    // millisecond must not tie
    const ts = Math.max(Date.now(), (this._lastTs.get(port) || 0) + 1);
    this._lastTs.set(port, ts);
    const where = `bridge port ${this._bridgeName}:${port}`;
    this._log.info(last === undefined
      ? `${where} ${current} (kernel ${kernelWord})`
      : `${where} ${last} -> ${current} (kernel ${kernelWord})`);
    // any new state ends the wait of a discarding that was not confirmed yet: it was transient
    const waiting = this._pendingBlocks.get(port);
    if (waiting) {
      clearTimeout(waiting.timer);
      this._pendingBlocks.delete(port);
      this._log.info(`${where} discarding was transient, not published`);
    }
    // learning and disabled are not published: a block ends at its forwarding, and a blocked port
    // that goes down stays blocked. A port never reported gets a forwarding baseline instead, as
    // the box does not log a key's first message and a block right after it would be lost.
    if (current === 'learning' || current === 'disabled') {
      if (!this._reportedStates.has(port)) this._emitPortState(port, 'forwarding', ts);
      return;
    }
    if (current !== 'discarding')
      return this._emitPortState(port, current, ts);
    // a discarding is held back: a port coming up, or a neighbour's topology change, passes
    // through it as designated and is not a loop block
    const pending = { ts, rechecks: 0 };
    this._pendingBlocks.set(port, pending);
    this._waitBlocked(port, pending);
  }

  _waitBlocked(port, pending) {
    pending.timer = setTimeout(() => this._confirmBlocked(port, pending),
      BridgePortStateSync.BLOCK_CONFIRM_MS);
  }

  // Publishes a discarding only if mstpd still has the port discarding as alternate or backup.
  async _confirmBlocked(port, pending) {
    const where = `bridge port ${this._bridgeName}:${port}`;
    const result = await mstpctl("showportdetail", this._bridgeName, port).catch(() => null);
    // a line that arrived during the read has dropped or replaced this wait
    if (this._pendingBlocks.get(port) !== pending) return;
    this._pendingBlocks.delete(port);
    const info = result && BridgeInterfacePlugin.parseStpPortDetail(result.stdout)[port];
    // mstpctl failing publishes anyway: a block is worse to miss than to overstate
    const role = info ? info.role : null;
    if (info && !(info.state === 'discarding' && (role === 'alternate' || role === 'backup'))) {
      // still designated and discarding: mstpd may turn it into a block without a new kernel line,
      // so look again, for as long as a legacy STP convergence can take
      if (info.state === 'discarding' && role === 'designated' && pending.rechecks < BridgePortStateSync.BLOCK_RECHECKS) {
        pending.rechecks++;
        this._pendingBlocks.set(port, pending);
        return this._waitBlocked(port, pending);
      }
      this._log.info(`${where} discarding not published (mstpd role ${role}, state ${info.state})`);
      return;
    }
    this._emitPortState(port, 'discarding', pending.ts, role);
  }

  _emitPortState(port, current, ts, role) {
    const reported = this._reportedStates.get(port);
    // a transient discarding that was not published leaves the port where it was
    if (reported === current) return;
    this._reportedStates.set(port, current);
    const labels = {
      current_state: current,
      last_state: reported === undefined ? null : reported,
      bridge: this._bridgeName, port, ok_value: 0, no_error: 1
    };
    if (role !== undefined) labels.role = role;
    era.addStateEvent(EventConstants.EVENT_BRIDGE_PORT_STP_STATE, port,
      BridgePortStateSync.EVENT_STATE_VALUES[current], labels, ts);
    this._log.info(`bridge port ${this._bridgeName}:${port} event ${current}${role ? ` role=${role}` : ''}`);
  }

  _scheduleApply(physicalIntf, stateNum) {
    this._pendingStates.set(physicalIntf, stateNum);
    if (this._runningIntfs.has(physicalIntf)) return;
    const p = this._runLoop(physicalIntf).finally(() => this._runLoopPromises.delete(physicalIntf));
    this._runLoopPromises.set(physicalIntf, p);
  }

  async _runLoop(physicalIntf) {
    this._runningIntfs.add(physicalIntf);
    try {
      while (this._pendingStates.has(physicalIntf)) {
        const stateNum = this._pendingStates.get(physicalIntf);
        this._pendingStates.delete(physicalIntf);
        await BridgePortStateSync.applyVlanPortStates(physicalIntf, stateNum, this._log)
          .catch(err => this._log && this._log.warn(`applyVlanPortStates failed for ${physicalIntf}`, err.message));
      }
    } finally {
      this._runningIntfs.delete(physicalIntf);
    }
  }

  static async getPhysicalIntf(vlanIntf) {
    if (!isVlanPort(vlanIntf)) return null;
    const entries = await fsp.readdir(`/sys/class/net/${vlanIntf}/`).catch(() => null);
    if (!entries) return null;
    const lowerEntry = entries.find(e => e.startsWith('lower_'));
    return lowerEntry ? lowerEntry.slice('lower_'.length) : null;
  }

  // Returns the STP port state number, null if physicalIntf has no native bridge master,
  // or undefined if the state file exists but could not be read (caller should skip).
  static async getNativeBridgePortState(physicalIntf) {
    const nativeBridge = await fsp.readlink(`/sys/class/net/${physicalIntf}/master`)
      .then(p => p.split('/').pop())
      .catch(() => null);
    if (!nativeBridge) return null;
    return BridgePortStateSync.readBrifState(nativeBridge, physicalIntf);
  }

  // The kernel's STP state number of a bridge port, or undefined if it can't be read.
  static async readBrifState(bridge, port) {
    return fsp.readFile(`/sys/class/net/${bridge}/brif/${port}/state`, 'utf8')
      .then(raw => parseInt(raw.trim(), 10))
      .catch(() => undefined);
  }

  // Set all VLAN sub-interfaces of physicalIntf to forwarding (stpState===3) or disabled.
  // All non-forwarding states (blocking, listening, learning, disabled) collapse to disabled:
  // the VLAN bridge has STP off, so only forwarding/disabled have defined kernel semantics there.
  static async applyVlanPortStates(physicalIntf, stpState, log) {
    const { forwarding, disabled } = BridgePortStateSync.STATE_NUMBERS;
    const targetState = stpState === forwarding ? 'forwarding' : 'disabled';
    const targetNum = stpState === forwarding ? forwarding : disabled;
    const allIntfs = await fsp.readdir('/sys/class/net/').catch(() => []);
    const vlanIntfs = allIntfs.filter(i => i.startsWith(`${physicalIntf}.`));
    for (const vlanIntf of vlanIntfs) {
      const vlanMaster = await fsp.readlink(`/sys/class/net/${vlanIntf}/master`).then(p => p.split('/').pop()).catch(() => null);
      const current = vlanMaster ? await BridgePortStateSync.readBrifState(vlanMaster, vlanIntf) : undefined;
      if (current === targetNum) continue;
      await execFile("sudo", ["bridge", "link", "set", "dev", vlanIntf, "state", targetState])
        .catch(err => { if (log) log.warn(`applyVlanPortStates: bridge link set dev ${vlanIntf} state ${targetState} failed`, err.message); });
    }
  }
}

// retries of a failed mstpctl call on a VLAN member, the pause doubles from the base
BridgePortStateSync.RETRY_MAX = 3;
BridgePortStateSync.RETRY_BASE_MS = 500;

// upper bound on how long startMonitor() waits for the initial per-interface sync to land
BridgePortStateSync.INITIAL_SYNC_TIMEOUT_MS = 3000;

// kernel bridge port state numbers, by the names `bridge monitor link` prints
BridgePortStateSync.STATE_NUMBERS = { disabled: 0, listening: 1, learning: 2, forwarding: 3, blocking: 4 };

// The port state for each kernel state; learning and disabled are tracked but not published.
// mstpd reports both listening and blocking as discarding.
{
  const n = BridgePortStateSync.STATE_NUMBERS;
  BridgePortStateSync.EVENT_STATE_NAMES = {
    [n.forwarding]: 'forwarding', [n.learning]: 'learning', [n.blocking]: 'discarding',
    [n.listening]: 'discarding', [n.disabled]: 'disabled'
  };
}
// how long a discarding waits before mstpd's role decides whether it is a loop block
BridgePortStateSync.BLOCK_CONFIRM_MS = 3000;
BridgePortStateSync.BLOCK_RECHECKS = 5;
// state_value of the event; shared with the AP and the switch, append only. Only these two are
// published; 1 (learning) and 3 (disabled) are retired and must not be reused.
BridgePortStateSync.EVENT_STATE_VALUES = { forwarding: 0, discarding: 2 };

// exposed for the stub tests
BridgeInterfacePlugin.BridgePortStateSync = BridgePortStateSync;
