/*    Copyright 2026 Firewalla Inc.
 *
 *    This program is free software: you can redistribute it and/or  modify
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

// Off-box: an uplink that failed once is held off for again after a backoff instead of never

let chai = require('chai');
let expect = chai.expect;

const stub = require('./stub_exec.js');
const pl = require('../../plugins/plugin_loader.js');
const util = require('../../util/util.js');
const OrangePlatform = stub.load(require.resolve('../../platform/orange/OrangePlatform.js'));

// 5G channels of the radio: 36-48 need no CAC, 100-112 usable DFS channels that need one
const IW_CHANNELS = [
  ...[36, 40, 44, 48].map(c => `\t\t* ${5000 + c * 5} MHz [${c}]\n\t\t  Maximum TX power: 23.0 dBm`),
  ...[100, 104, 108, 112].map(c => `\t\t* ${5000 + c * 5} MHz [${c}]\n\t\t  Radar detection\n\t\t  DFS state: usable (for 100 sec)`),
].join("\n");

describe('Test Orange backoff of an uplink held off for before', function() {
  this.timeout(30000);
  const orig = {getPluginInstances: pl.getPluginInstances, getPluginInstance: pl.getPluginInstance, delay: util.delay};
  let platform;
  let paused;
  let activeWANs;

  const auth = () => platform.onEvent("EVENT_WPA_AUTHENTICATING", {pid: "[1]", bssid: "32:6d:31:00:00:01", ssid: "uplink", freq: 5540});
  const attempted = (agoMs, count) => platform.apStateAutomata.bands["5g"].attemptedSSIDs.set("uplink", {ts: Date.now() - agoMs, count});

  beforeEach(() => {
    stub.reset();
    stub.outputFor("iw phy", IW_CHANNELS);
    platform = new OrangePlatform();
    clearInterval(platform.apStateAutomataTask);
    platform.apStateAutomata.wpaSupplicantPID = "[1]";
    paused = [];
    platform.pauseAP = (b) => paused.push(b);
    platform._get80211PhyName = async () => "phy1";
    platform.getWpaCliBinPath = async () => "wpa_cli";
    platform._getPrimaryAPInterface = async (b) => b === "5g" ? "wlan5g_a" : "wlan24g_a";
    platform._getChandef = async (intf) => intf === "wlan5g_a" ? {channel: 36, freq: 5180, width: 80, center1: 5210} : null;
    activeWANs = [];
    pl.getPluginInstances = (category) => category === "hostapd" ? {wlan5g_a: {networkConfig: {params: {hw_mode: "a", channel: 36}}}} : {};
    pl.getPluginInstance = (category, name) => category === "routing" ? {getActiveWANPlugins: () => activeWANs} : null;
    util.delay = async () => {};
  });
  afterEach(() => {
    Object.assign(pl, {getPluginInstances: orig.getPluginInstances, getPluginInstance: orig.getPluginInstance});
    util.delay = orig.delay;
  });

  it('skips an uplink attempted within the backoff', async() => {
    attempted(60000, 1);
    await auth();
    expect(paused).to.eql([]);
  });

  it('holds the AP off again for an uplink once the backoff passed, while no other WAN is ready', async() => {
    attempted(130000, 5);
    await auth();
    expect(paused).to.eql(["5g"]);
  });

  it('backs off up to 2 minutes while offline, up to 30 minutes with another WAN ready', () => {
    expect(platform._attemptBackoff(1)).to.equal(120000);
    expect(platform._attemptBackoff(5)).to.equal(120000);
    activeWANs = [{name: "eth0"}];
    expect(platform._attemptBackoff(2)).to.equal(240000);
    expect(platform._attemptBackoff(10)).to.equal(1800000);
    activeWANs = [{name: "wlan0"}];
    expect(platform._attemptBackoff(5)).to.equal(120000);
  });

  it('counts the first attempt of another silence period', async() => {
    attempted(130000, 2);
    await auth();
    const stateAutomata = platform.apStateAutomata.bands["5g"];
    expect(stateAutomata.state).to.equal("STATE_AP_SILENCE");
    await auth();
    expect(stateAutomata.attemptedSSIDs.get("uplink").count).to.equal(3);
  });

  it('records the attempt that started the silence period, so the next one after it backs off', async() => {
    await auth();
    const stateAutomata = platform.apStateAutomata.bands["5g"];
    expect(stateAutomata.state).to.equal("STATE_AP_SILENCE");
    expect(stateAutomata.attemptedSSIDs.get("uplink").count).to.equal(1);
    stateAutomata.state = "STATE_NORMAL";
    paused.length = 0;
    await auth();
    expect(paused).to.eql([]);
  });

  it('extends the silence period once for the attempt that started it', async() => {
    await auth();
    const stateAutomata = platform.apStateAutomata.bands["5g"];
    stateAutomata.silenceEndTs = 0;
    await auth();
    expect(stateAutomata.silenceEndTs).to.be.above(Date.now() + 40000);
    stateAutomata.silenceEndTs = 0;
    await auth();
    expect(stateAutomata.silenceEndTs).to.equal(0);
  });
});
