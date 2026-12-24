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

const STATE_PENDING = "pending";
const STATE_COMMITTED = "committed";
const STATE_REVERTED = "reverted";
const STATE_REVERT_FAILED = "revert_failed";

// the config of an append runs until a commit saves it, or a revert, requested or on timeout, applies the persisted config again.
// The transaction is recorded in redis, so one cut off by a restart is reverted at the next start and its outcome can be read
class ConfigTransaction {
  constructor() {
    this.open = false;
    this.transID = null;
    this.task = null;
    this.gen = 0; // lets an auto-revert that already fired detect a newer append, commit or revert
    this.record = null;
    this.bootRevert = false; // a transaction cut off by a reboot ends once the boot has applied the persisted config
    this.revertedAtStart = false; // the network changed before the API listened, so FireMain missed the change
  }

  isOpen() {
    return this.open;
  }

  getTransID() {
    return this.transID;
  }

  // the config the network should run: the candidate while a transaction is open, else the persisted one
  async getEffectiveConfig() {
    return ncm.getActiveConfig(this.open);
  }

  async _bootId() {
    return (await fsp.readFile("/proc/sys/kernel/random/boot_id", {encoding: "utf8"})).trim();
  }

  async _saveRecord(record) {
    this.record = record;
    await ncm.saveTransactionRecord(record);
  }

  // before an append applies the config: the candidate and the record are saved first, so a restart during the apply reverts it too
  async begin(transID, config, timeout = T_REVERT_TIMEOUT) {
    const now = Date.now();
    const since = this.open && this.record ? this.record.since : now;
    this.bootRevert = false;
    await ncm.saveConfig(config, true);
    await this._saveRecord({transID, state: STATE_PENDING, since, deadline: now + timeout, bootId: await this._bootId()});
  }

  // opens the transaction once its config is applied, or extends it with a new window
  async arm(transID, timeout = T_REVERT_TIMEOUT) {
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

  // closes the transaction and records how it ended
  async _finish(state, reason, errors = []) {
    this.close();
    const record = Object.assign(_.omit(this.record, ["deadline"]), {state, reason, endedAt: Date.now()});
    if (state !== STATE_COMMITTED)
      record.errors = errors;
    await this._saveRecord(record);
  }

  // errors of the apply, or of the LAN services that did not come back after it
  async _applyAndCheck(config) {
    const errors = await ncm.tryApplyConfig(config, false, false).catch((err) => [err.message]);
    if (!_.isEmpty(errors))
      return errors;
    return this._waitForServices();
  }

  // an AP band paused for the uplink resumes under the config lock a rollback holds, so it is not waited for
  async _waitForServices() {
    return serviceStatus.waitUntilOk(SERVICE_WAIT, {ignorePausedAP: true});
  }

  async _markPrepared() {
    await fsp.writeFile(PREPARED_MARKER, "");
  }

  // apply_current_config of the boot has applied the persisted config, or failed to, with these errors
  async bootApplied(config, errors) {
    if (!this.bootRevert)
      return;
    this.bootRevert = false;
    await this._revert(config, "reboot", _.isEmpty(errors) ? await this._waitForServices() : errors);
  }

  // applies the persisted config again, unless firstErrors gives the outcome of an attempt already made; on errors once more,
  // rebuilding every plugin. notPrepared: the environment the apply needs could not be prepared
  async _revert(config, reason, firstErrors = null, notPrepared = []) {
    let errors = firstErrors || await this._applyAndCheck(config);
    if (!_.isEmpty(errors)) {
      log.error(`Failed to revert config change transaction, retry with a full rebuild in ${REVERT_RETRY_DELAY / 1000} seconds`, errors);
      await util.delay(REVERT_RETRY_DELAY);
      pl.markAllForRebuild();
      errors = await this._applyAndCheck(config);
    }
    errors = notPrepared.concat(errors);
    if (_.isEmpty(errors))
      log.info(`Config change transaction is reverted (${reason}), ncid`, config && config.ncid);
    else
      log.error(`Failed to revert config change transaction (${reason})`, errors);
    await this._finish(_.isEmpty(errors) ? STATE_REVERTED : STATE_REVERT_FAILED, reason, errors);
    return errors;
  }

  // at start, before the API listens: a transaction still pending was cut off by a restart of FireRouter or of the box.
  // Returns true if it has set up the plugins, in place of the dry run of a normal start
  async recover(activeConfig) {
    const record = await ncm.getTransactionRecord();
    if (!record || record.state !== STATE_PENDING)
      return false;
    this.record = record;
    const candidate = await ncm.getActiveConfig(true);
    const persisted = await ncm.getActiveConfig(false);
    if (candidate && persisted && candidate.ncid && candidate.ncid === persisted.ncid) {
      log.info("Config change transaction was committed before the restart, ncid", persisted.ncid);
      await this.committed();
      return false;
    }
    // the plugins take the state of the candidate, so the persisted config applied next also removes what only the candidate has,
    // files that outlive a reboot included
    if (candidate)
      await ncm.tryApplyConfig(candidate, true, false);
    if (record.bootId !== await this._bootId()) {
      log.info("Config change transaction is cut off by a reboot, it ends once the boot applies the persisted config");
      this.bootRevert = true;
      return true;
    }
    log.info("Reverting config change transaction left open by a restart of FireRouter, the network may still run its config");
    // the new process does not know the rules the old one added, preparing the environment starts them afresh, as an upgrade does.
    // A following init_network_config, e.g. of an upgrade, then need not prepare again, which would empty the chains under
    // plugins that remember what they added there
    const notPrepared = await ns.prepareEnvironment().then(() => []).catch((err) => {
      log.error("Failed to prepare network environment", err.message);
      return [`network environment is not prepared: ${err.message}`];
    });
    if (_.isEmpty(notPrepared))
      await this._markPrepared().catch((err) => log.error("Failed to mark the network environment prepared", err.message));
    await this._revert(activeConfig, "restart", null, notPrepared);
    this.revertedAtStart = true;
    return true;
  }
}

module.exports = new ConfigTransaction();
