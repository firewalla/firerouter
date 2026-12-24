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

const T_REVERT_TIMEOUT = 120 * 1000; // revert back to previous persisted config in 2 minutes

// the config of an append runs until a commit saves it, or a revert, requested or on timeout, applies the persisted config again
class ConfigTransaction {
  constructor() {
    this.open = false;
    this.transID = null;
    this.task = null;
    this.gen = 0; // lets an auto-revert that already fired detect a newer append, commit or revert
  }

  isOpen() {
    return this.open;
  }

  getTransID() {
    return this.transID;
  }

  // opens the transaction, or extends it with a new window
  arm(transID, timeout = T_REVERT_TIMEOUT) {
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
      const oldConfig = await ncm.getActiveConfig(false);
      log.info("Automatically revert back to previous persisted config, ncid", oldConfig && oldConfig.ncid);
      await ncm.tryApplyConfig(oldConfig).catch((err) => {
        log.error(
          `Failed to automatically revert to old config`,
          err.message
        );
      });
      this.task = null;
      this.open = false;
      this.transID = null;
    }).catch((err) => {
      log.error("Failed to automatically revert config change transaction", err.message);
    }), timeout);
  }

  // ends the transaction and drops its automatic revert
  close() {
    if (this.task)
      clearTimeout(this.task);
    this.gen++;
    this.open = false;
    this.transID = null;
  }
}

module.exports = new ConfigTransaction();
