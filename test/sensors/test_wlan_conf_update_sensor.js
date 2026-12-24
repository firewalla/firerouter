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

'use strict'

const chai = require('chai');
const expect = chai.expect;

const ncm = require('../../core/network_config_mgr.js');
const txn = require('../../core/config_transaction.js');
const r = require('../../util/firerouter.js');
const WlanConfUpdateSensor = require('../../sensors/wlan_conf_update_sensor.js');

describe('Test wlan conf update sensor during a config change transaction', function() {
  const methods = ['acquireConfigRWLock', 'getActiveConfig', 'tryApplyConfig', 'saveConfig'];
  const originals = {};
  const originalVerify = r.verifyPermanentMAC;
  let applied, saved;

  beforeEach(() => {
    for (const m of methods)
      originals[m] = ncm[m];
    applied = [];
    saved = [];
    r.verifyPermanentMAC = async () => true;
    ncm.acquireConfigRWLock = async (callback) => callback();
    ncm.getActiveConfig = async () => ({ interface: { wlan: {} } });
    ncm.tryApplyConfig = async (config) => { applied.push(config); return []; };
    ncm.saveConfig = async (config) => { saved.push(config); };
  });

  afterEach(() => {
    for (const m of methods)
      ncm[m] = originals[m];
    r.verifyPermanentMAC = originalVerify;
    txn.open = false;
  });

  it('should leave the network config alone while a transaction is open', async () => {
    txn.open = true;
    await new WlanConfUpdateSensor({}).checkAndUpdateNetworkConfig('wlan0');
    expect(applied).to.have.length(0);
    expect(saved).to.have.length(0);
  });
});
