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

const stub = require('./stub_exec.js');
const pl = require('../../plugins/plugin_loader.js');
const OrangePlatform = stub.load(require.resolve('../../platform/orange/OrangePlatform.js'));

describe('Test Orange hostapd status for the LAN service check', function() {
  const originalAcquire = pl.acquireApplyLock;
  const originalSetTimeout = global.setTimeout;
  let platform, timers;

  beforeEach(() => {
    stub.reset();
    platform = new OrangePlatform();
    clearInterval(platform.apStateAutomataTask);
    timers = [];
  });

  afterEach(() => {
    pl.acquireApplyLock = originalAcquire;
    global.setTimeout = originalSetTimeout;
  });

  it('should need one unit per band an enabled AP is on, except a paused one', () => {
    const originalInstances = pl.getPluginInstances;
    const ap = (hw_mode, enabled) => ({ networkConfig: { enabled, params: { hw_mode } } });
    let instances = {};
    pl.getPluginInstances = (category) => category === "hostapd" ? instances : {};
    try {
      expect(platform.getRequiredHostapdUnits()).to.deep.equal([]);
      instances = { wlan24g_a: ap("g", true), wlan5g_a: ap("a", true), wlan5g_b: ap("a", false) };
      expect(platform.getRequiredHostapdUnits()).to.deep.equal(["firerouter_hostapd@band_2.4g", "firerouter_hostapd@band_5g"]);
      instances = { wlan24g_a: ap("g", true), wlan5g_b: ap("a", false) };
      expect(platform.getRequiredHostapdUnits()).to.deep.equal(["firerouter_hostapd@band_2.4g"], 'a disabled AP needs nothing');
      instances = { wlan24g_a: ap("g", true), wlan5g_a: ap("a", true) };
      platform.apPause["5g"] = true;
      expect(platform.getRequiredHostapdUnits()).to.deep.equal(["firerouter_hostapd@band_2.4g"]);
      expect(platform.isAPPaused()).to.equal(true);
    } finally {
      pl.getPluginInstances = originalInstances;
    }
  });

  it('should keep a scheduled hostapd restart pending until it has run', async () => {
    let release;
    const lockFree = new Promise((resolve) => { release = resolve; });
    let done;
    pl.acquireApplyLock = (fn) => { done = lockFree.then(fn); return done; };
    // nothing left on the band, the restart only stops hostapd
    platform._mergeHostapdConfig = async () => [];
    global.setTimeout = (fn) => { timers.push(fn); return { fake: true }; };
    expect(platform.isHostapdRestartPending()).to.equal(false);
    platform.scheduleHostapdRestart("5g");
    expect(platform.isHostapdRestartPending()).to.equal(true, 'scheduled');
    global.setTimeout = originalSetTimeout;
    timers[0]();
    expect(platform.isHostapdRestartPending()).to.equal(true, 'waiting for the apply lock');
    release();
    await done;
    await new Promise((resolve) => setImmediate(resolve));
    expect(stub.matching("systemctl stop firerouter_hostapd@band_5g")).to.have.length(1);
    expect(platform.isHostapdRestartPending()).to.equal(false, 'done');
  });
});
