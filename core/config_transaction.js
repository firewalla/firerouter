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

const log = require('../util/logger.js')(__filename);
const ncm = require('./network_config_mgr.js');
const ns = require('./network_setup.js');
const serviceStatus = require('./service_status.js');
const pl = require('../plugins/plugin_loader.js');
const util = require('../util/util.js');
const fsp = require('fs').promises;
const _ = require('lodash');

const T_REVERT_TIMEOUT = 120 * 1000; // revert back to previous persisted config in 2 minutes
const REVERT_RETRY_DELAY = 10 * 1000;
const SERVICE_WAIT = 60 * 1000;
const PREPARED_MARKER = "/dev/shm/firerouter.prepared"; // init_network_config prepares the environment once per boot unless it exists
const BOOT_RECOVERY_WAIT = 240 * 1000; // under the server's 300 s request timeout

const STATE_PENDING = "pending";
const STATE_COMMITTED = "committed";
const STATE_REVERTED = "reverted";
const STATE_REVERT_FAILED = "revert_failed";

// the config of an append runs until a commit saves it, or a revert, requested or on timeout, applies the persisted config again.
// A journal synced to disk before every apply keeps what recovery needs, so one cut off by a restart or a power loss is reverted
// at the next start; the outcome is recorded in redis for clients to read
class ConfigTransaction {
  constructor() {
    this.open = false;
    this.transID = null;
    this.task = null;
    this.gen = 0; // lets an auto-revert that already fired detect a newer append, commit or revert
    this.record = null;
    // {transID, bootId, target, applied, staged}: the config to roll back to, the candidate that runs and the one being applied;
    // once it ends {transID, outcome}, with the committed config and its target after a commit
    this.journal = null;
    this.bootRevert = false; // a transaction cut off by a reboot ends once the boot has applied the persisted config
    this.bootRecovered = null; // resolves when it has
    this.revertedAtStart = false; // the network changed before the API listened, so FireMain missed the change
    this.deferred = new Map(); // work held back while a transaction is open, run once it ends
  }

  isOpen() {
    return this.open;
  }

  getTransID() {
    return this.transID;
  }

  isBootRevert() {
    return this.bootRevert;
  }

  _setBootRevert(value) {
    this.bootRevert = value;
    if (value) {
      this.bootRecovered = new Promise((resolve) => { this._bootRecoveredResolve = resolve; });
    } else if (this._bootRecoveredResolve) {
      this._bootRecoveredResolve();
      this._bootRecoveredResolve = null;
    }
  }

  // config writes wait for the rollback of a transaction cut off by a reboot, which the boot's own apply finishes; false if it
  // has not finished in time
  async waitForBootRecovery(timeout = BOOT_RECOVERY_WAIT) {
    if (!this.bootRevert)
      return true;
    let timer = null;
    const finished = await Promise.race([this.bootRecovered.then(() => true),
      new Promise((resolve) => { timer = setTimeout(() => resolve(false), timeout); })]);
    clearTimeout(timer);
    return finished;
  }

  // the config the network should run: the applied candidate while a transaction is open, else the persisted one
  async getEffectiveConfig() {
    return ncm.getActiveConfig(this.open);
  }

  // runs fn once the open transaction ends, once per key
  deferUntilEnd(key, fn) {
    this.deferred.set(key, fn);
  }

  async _bootId() {
    return (await fsp.readFile("/proc/sys/kernel/random/boot_id", {encoding: "utf8"})).trim();
  }

  async _saveRecord(record) {
    this.record = record;
    await ncm.saveTransactionRecord(record);
  }

  async _saveJournal(journal) {
    this.journal = journal;
    await ncm.saveTransactionJournal(journal);
  }

  // before an append applies the config: the journal reaches the disk first, with the config to roll back to and the candidate
  // already running, so a restart or a power loss during the apply reverts both, to what ran before even if redis lost it
  async begin(transID, config, timeout = T_REVERT_TIMEOUT) {
    const now = Date.now();
    const extending = this.open && this.journal;
    const since = extending && this.record ? this.record.since : now;
    const target = extending ? this.journal.target : await ncm.getActiveConfig(false);
    const applied = extending ? this.journal.applied : null;
    const bootId = await this._bootId();
    // orders attempts that reuse a transID without trusting the clock
    const seq = extending && this.record && this.record.seq ? this.record.seq : (this.seq = (this.seq || 0) + 1);
    // the saved config to roll back to reaches the disk before anything changes, so a power cut cannot leave redis with an older
    // one; the journal and the record saved below need not wait, they are synced or kept in the journal
    if (!extending) {
      await ncm.saveRedisToDisk().catch((err) => {
        throw new Error(`the saved config could not be made durable before the transaction, nothing is applied: ${err.message}`);
      });
    }
    await this._saveJournal({transID, seq, since, bootId, target, applied, staged: config});
    await this._saveRecord({transID, seq, state: STATE_PENDING, since, deadline: now + timeout, bootId});
  }

  // opens the transaction once its config is applied, or extends it with a new window; only now /active shows the candidate
  async arm(transID, config, timeout = T_REVERT_TIMEOUT) {
    await ncm.saveConfig(config, true);
    await this._saveJournal(Object.assign({}, this.journal, {applied: config, staged: null}));
    log.info(`in transaction context now, revert in ${timeout / 1000} seconds unless committed`);
    this.open = true;
    this.transID = transID;
    if (this.task) clearTimeout(this.task);
    const gen = ++this.gen;
    this.task = setTimeout(() => ncm.acquireConfigRWLock(async () => {
      if (gen !== this.gen || !this.open) {
        log.info("Skip stale automatic revert, the transaction was extended, committed or reverted");
        return;
      }
      // still open while the persisted config applies, so /active shows the candidate until it is replaced
      const oldConfig = await ncm.getActiveConfig(false);
      log.info("Automatically revert back to previous persisted config, ncid", oldConfig && oldConfig.ncid);
      await this._revert(oldConfig, "timeout");
    }).catch((err) => {
      log.error("Failed to automatically revert config change transaction", err.message);
    }), timeout);
    await this._saveRecord(Object.assign({}, this.record, {deadline: Date.now() + timeout}));
  }

  // ends the transaction and drops its automatic revert
  close() {
    if (this.task)
      clearTimeout(this.task);
    this.task = null;
    this.gen++;
    this.open = false;
    this.transID = null;
  }

  // saves the applied candidate as the persisted config; the journal keeps it until then and after, as redis saves to disk only
  // seconds later
  // returns errors if the commit reached no disk at all, neither through the journal nor through redis
  async commit(config) {
    const journalSaved = await this._finish(STATE_COMMITTED, "commit", [], {committed: config, target: this.journal && this.journal.target});
    await ncm.saveConfig(config, false);
    // on disk before the client hears of the commit; if not, the journal keeps the committed config for the next start
    const diskError = await ncm.saveRedisToDisk().then(() => null, (err) => err);
    if (!diskError)
      return [];
    const errors = [journalSaved ? `the committed config is not on disk yet, the journal keeps it: ${diskError.message}`
      : `the commit is not on disk, a power cut would lose it: ${diskError.message}`];
    log.error("Failed to save the committed config to disk", errors);
    await this._saveRecord(Object.assign({}, this.record, {errors}));
    return journalSaved ? [] : errors;
  }

  async committed() {
    await this._finish(STATE_COMMITTED, "commit");
  }

  // an append failed to apply, the persisted config is applied again the checked way; returns the errors of that
  async applyFailed() {
    this.close();
    return this._revert(await ncm.getActiveConfig(false), "apply_failed");
  }

  // a requested revert runs like the automatic one; returns its errors
  async revertNow() {
    this.close();
    return this._revert(await ncm.getActiveConfig(false), "revert");
  }

  // applies the config the network should run again, e.g. on an uplink change: a failure while a transaction is open rolls it
  // back the checked way, instead of tryApplyConfig's own rollback leaving the transaction open on the persisted config
  async reapplyEffectiveConfig(config) {
    const open = this.open;
    const errors = await ncm.tryApplyConfig(config, false, !open).catch((err) => [err.message]);
    if (open && !_.isEmpty(errors))
      return this.applyFailed();
    return errors;
  }

  // closes the transaction, records how it ended, and runs what waited for it. The outcome replaces the transaction in the
  // journal, so a power loss before redis saves the record still leaves it to be read at the next start
  async _finish(state, reason, errors = [], journalExtra = {}) {
    this.close();
    const record = Object.assign(_.omit(this.record, ["deadline"]), {state, reason, endedAt: Date.now()});
    if (state !== STATE_COMMITTED)
      record.errors = errors;
    const journalSaved = await this._saveJournal(Object.assign({transID: record.transID, seq: record.seq, outcome: record}, journalExtra))
      .then(() => true, (err) => {
        log.error("Failed to save the outcome of the config transaction to its journal", err.message);
        return false;
      });
    this.journal = null;
    await this._saveRecord(record);
    if (state !== STATE_COMMITTED) {
      // /active has shown the persisted config since it was applied, FireMain reads it again now that the outcome is known
      await pl.publishChangeApplied().then(() => pl.publishIfaceChangeApplied()).catch((err) => {
        log.error("Failed to publish the config change of the rollback", err.message);
      });
    }
    const deferred = [...this.deferred.values()];
    this.deferred.clear();
    // after the config lock this runs under is released, as the deferred work takes it itself
    for (const fn of deferred)
      setImmediate(() => Promise.resolve().then(fn).catch((err) => log.error("Failed to run work deferred by a config transaction", err.message)));
    return journalSaved;
  }

  // errors of the apply, or of the LAN services or bridge ports that did not come back after it. Once applied, /active shows the
  // persisted config
  async _applyAndCheck(config, rebuild = false) {
    const errors = await ncm.tryApplyConfig(config, false, false, rebuild).catch((err) => [err.message]);
    this.lastApplyErrors = errors || [];
    this.close();
    return _.isEmpty(errors) ? this._verify(config) : errors;
  }

  // after an apply without errors: the LAN services are up and every bridge has its members
  async _verify(config) {
    return (await this._waitForServices()).concat(await this._checkBridges(config));
  }

  // the bridge an interface is in: null if none, undefined if the interface is absent
  async _bridgeOf(intf) {
    if (!await fsp.access(`/sys/class/net/${intf}`).then(() => true, () => false))
      return undefined;
    return util.getBridgeMaster(intf);
  }

  // the bridge plugin only logs a member it failed to attach, so a present member outside its bridge is looked for here, and a
  // VLAN member FireRouter creates must be present; an AP interface is left to hostapd, which attaches it itself
  async _checkBridges(config) {
    const errors = [];
    const aps = _.get(config, "hostapd") || {};
    const vlans = _.get(config, ["interface", "vlan"]) || {};
    for (const [name, bridge] of Object.entries(_.get(config, ["interface", "bridge"]) || {})) {
      if (bridge.enabled === false)
        continue;
      for (const member of bridge.intf || []) {
        if (aps[member])
          continue;
        const master = await this._bridgeOf(member);
        if (master === undefined ? vlans[member] && vlans[member].enabled !== false : master !== name)
          errors.push(`bridge ${name} lacks its member ${member}`);
      }
    }
    return errors;
  }

  // an AP band paused for the uplink resumes under the config lock a rollback holds, so it is not waited for
  async _waitForServices() {
    return serviceStatus.waitUntilOk(SERVICE_WAIT, {ignorePausedAP: true});
  }

  async markPrepared() {
    await this._markPrepared().catch((err) => log.error("Failed to mark the network environment prepared", err.message));
  }

  async _markPrepared() {
    await fsp.writeFile(PREPARED_MARKER, "");
  }

  // the environment the persisted config needs, prepared afresh as an upgrade does; returns what failed
  async _prepare() {
    try {
      await ns.prepareEnvironment();
    } catch (err) {
      log.error("Failed to prepare network environment", err.message);
      return [`network environment is not prepared: ${err.message}`];
    }
    // a following init_network_config, e.g. of an upgrade, need not prepare again, which would empty the chains under plugins
    // that remember what they added there
    await this.markPrepared();
    return [];
  }

  // apply_current_config of the boot has applied the persisted config, or failed to, with these errors. The checked rollback runs
  // before the boot hears the result, so a failure its retry repairs does not stop the boot. Returns the errors of the last apply:
  // a service still down is in the record, and stops no boot whose network applied
  async bootApplied(config, errors, retry = true) {
    if (!this.bootRevert)
      return errors;
    if (!retry) {
      await this._finish(STATE_REVERT_FAILED, "reboot", errors);
      this._setBootRevert(false);
      return errors;
    }
    this.lastApplyErrors = errors || [];
    const firstErrors = _.isEmpty(errors) ? await this._verify(config) : errors;
    await this._revert(config, "reboot", {firstErrors});
    this._setBootRevert(false);
    return this.lastApplyErrors;
  }

  // the boot could not prepare the environment for its apply, it fails before the apply that would end the transaction
  async bootPrepareFailed(errors) {
    await this.bootApplied(null, errors, false);
  }

  // at start, before anything reads the persisted config: puts back a committed config whose save to disk failed. The config a
  // transaction rolls back to is on disk before it applies anything, so redis holding something else is a later save, kept
  async restorePersisted() {
    const journal = await ncm.getTransactionJournal();
    if (!journal || !journal.outcome || !journal.committed || !journal.target)
      return;
    const persisted = await ncm.getActiveConfig(false);
    const ncid = persisted && persisted.ncid;
    if (ncid === journal.target.ncid && journal.committed.ncid !== ncid) {
      log.info("Restore the committed config redis lost, ncid", journal.committed.ncid);
      await ncm.saveConfig(journal.committed, false);
    }
  }

  // applies the persisted config again, unless firstErrors gives the outcome of an attempt already made; on any failure once
  // more, preparing again an environment that failed to prepare and rebuilding every plugin. extraErrors: what an earlier step of
  // the rollback could not undo
  async _revert(config, reason, {firstErrors = null, notPrepared = [], extraErrors = []} = {}) {
    let errors = firstErrors || await this._applyAndCheck(config);
    if (!_.isEmpty(errors) || !_.isEmpty(notPrepared)) {
      log.error(`Failed to revert config change transaction, retry with a full rebuild in ${REVERT_RETRY_DELAY / 1000} seconds`,
        notPrepared.concat(errors));
      await util.delay(REVERT_RETRY_DELAY);
      if (!_.isEmpty(notPrepared))
        notPrepared = await this._prepare();
      errors = await this._applyAndCheck(config, true);
    }
    errors = notPrepared.concat(extraErrors, errors);
    if (_.isEmpty(errors))
      log.info(`Config change transaction is reverted (${reason}), ncid`, config && config.ncid);
    else
      log.error(`Failed to revert config change transaction (${reason})`, errors);
    await this._finish(_.isEmpty(errors) ? STATE_REVERTED : STATE_REVERT_FAILED, reason, errors);
    return errors;
  }

  // the objects of both candidates of an extension cut off during its apply, each plugin instance taken from the later one
  _union(applied, staged) {
    if (!applied || !staged)
      return applied || staged;
    const union = Object.assign({}, applied, staged);
    for (const key of Object.keys(union)) {
      if (key === "interface") {
        union.interface = {};
        for (const type of _.union(Object.keys(applied.interface || {}), Object.keys(staged.interface || {})))
          union.interface[type] = Object.assign({}, (applied.interface || {})[type], (staged.interface || {})[type]);
      } else if (_.isPlainObject(applied[key]) && _.isPlainObject(staged[key])) {
        union[key] = Object.assign({}, applied[key], staged[key]);
      }
    }
    return union;
  }

  // at start, before the API listens: a journal left behind is a transaction cut off by a restart of FireRouter or of the box.
  // Returns true if it has set up the plugins, in place of the dry run of a normal start
  async recover(activeConfig) {
    const journal = await ncm.getTransactionJournal();
    const record = await ncm.getTransactionRecord();
    this.seq = Math.max(this.seq || 0, (journal && journal.seq) || 0, (record && record.seq) || 0);
    if (journal && journal.outcome) {
      // redis may have lost the record of the last transaction, the journal keeps it; a client may reuse its transID, so the
      // sequence tells which attempt redis kept
      if (!record || record.transID !== journal.outcome.transID || record.state === STATE_PENDING || (record.seq || 0) < (journal.outcome.seq || 0))
        await this._saveRecord(journal.outcome);
      return false;
    }
    if (!journal) {
      // the journal is on disk before any apply begins, a pending record without one had changed nothing
      if (record && record.state === STATE_PENDING) {
        this.record = record;
        await this._finish(STATE_REVERTED, record.bootId === await this._bootId() ? "restart" : "reboot");
      }
      return false;
    }
    this.journal = journal;
    if (record && record.transID === journal.transID && (record.seq || 0) === (journal.seq || 0)) {
      this.record = record;
    } else {
      // redis lost the pending record of this attempt, it may hold an earlier one with the same transID
      await this._saveRecord(_.pickBy({transID: journal.transID, seq: journal.seq, state: STATE_PENDING, since: journal.since, bootId: journal.bootId}, (v) => v !== undefined));
    }
    const persisted = await ncm.getActiveConfig(false);
    if (journal.applied && persisted && journal.applied.ncid && journal.applied.ncid === persisted.ncid && !journal.staged) {
      log.info("Config change transaction was committed before the restart, ncid", persisted.ncid);
      await this.committed();
      return false;
    }
    // the plugins take the state of a candidate, so the persisted config applied next also removes what only it has
    if (journal.bootId !== await this._bootId()) {
      // after a reboot only files outlive the candidates, the boot's apply removes those of both
      const candidate = this._union(journal.applied, journal.staged);
      if (candidate)
        await ncm.tryApplyConfig(candidate, true, false);
      log.info("Config change transaction is cut off by a reboot, it ends once the boot applies the persisted config");
      this._setBootRevert(true);
      return true;
    }
    log.info("Reverting config change transaction left open by a restart of FireRouter, the network may still run its config");
    // the new process does not know the rules the old one added: preparing the environment starts them afresh, and does so before
    // any apply fills the caches of plugins, such as NAT, that would then trust rules it removed
    const notPrepared = await this._prepare();
    let cleanupErrors = [];
    if (journal.applied && journal.staged) {
      // an extension cut off during its apply: what each candidate left live is removed the way that candidate set it up, the
      // first one's by applying the persisted config from its state, the second one's by the checked rollback after it
      for (let attempt = 0; attempt < 2; attempt++) {
        if (attempt)
          await util.delay(REVERT_RETRY_DELAY);
        await ncm.tryApplyConfig(journal.applied, true, false);
        cleanupErrors = await ncm.tryApplyConfig(activeConfig, false, false).catch((err) => [err.message]);
        if (_.isEmpty(cleanupErrors))
          break;
        log.error("Failed to remove what the first candidate left", cleanupErrors);
      }
    }
    if (journal.staged || journal.applied)
      await ncm.tryApplyConfig(journal.staged || journal.applied, true, false);
    await this._revert(activeConfig, "restart", {notPrepared,
      extraErrors: cleanupErrors.map(e => `first candidate not removed: ${e}`)});
    this.revertedAtStart = true;
    return true;
  }
}

module.exports = new ConfigTransaction();
