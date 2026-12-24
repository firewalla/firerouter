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

const { exec } = require('child-process-promise');
const log = require('./logger.js')(__filename);

const RESTART_DELAY = 5000;

// restarts a systemd unit once, a delay after the first request, the requests in between share that restart
class ServiceRestarter {
  constructor(unit) {
    this.unit = unit;
    this.task = null;
    this.running = null;
    this.started = 0;
  }

  schedule() {
    if (this.task)
      return;
    this.task = setTimeout(() => {
      const running = exec(`sudo systemctl stop ${this.unit}; sudo systemctl start ${this.unit}`).catch((err) => {
        log.warn(`Failed to restart ${this.unit}`, err.message);
      }).finally(() => {
        if (this.running === running)
          this.running = null;
      });
      this.running = running;
      this.started++;
      this.task = null;
    }, RESTART_DELAY);
  }

  // a restart is scheduled or still running
  isPending() {
    return Boolean(this.task || this.running);
  }
}

const restarters = {};

function getRestarter(unit) {
  if (!restarters[unit])
    restarters[unit] = new ServiceRestarter(unit);
  return restarters[unit];
}

module.exports = {
  getRestarter
};
