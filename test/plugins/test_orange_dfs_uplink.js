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

// Off-box: an uplink whose 5G the AP cannot switch to silences the AP and holds the STA to that 5G, and an AP the STA did not
// rejoin on its band comes back on the channel it ran on

let chai = require('chai');
let expect = chai.expect;

const stub = require('./stub_exec.js');
const pl = require('../../plugins/plugin_loader.js');
const util = require('../../util/util.js');
const OrangePlatform = stub.load(require.resolve('../../platform/orange/OrangePlatform.js'));

// 5G channels: 36-48 need no CAC, 52-64 usable DFS (CAC needed), 100-112 available DFS (CAC done)
const IW_CHANNELS = [
  ...[36, 40, 44, 48].map(c => `\t\t* ${5000 + c * 5} MHz [${c}]\n\t\t  Maximum TX power: 23.0 dBm`),
  ...[52, 56, 60, 64].map(c => `\t\t* ${5000 + c * 5} MHz [${c}]\n\t\t  Radar detection\n\t\t  DFS state: usable (for 100 sec)`),
  ...[100, 104, 108, 112].map(c => `\t\t* ${5000 + c * 5} MHz [${c}]\n\t\t  Radar detection\n\t\t  DFS state: available (for 100 sec)`),
].join("\n");

describe('Test Orange uplink on a 5G channel the AP cannot switch to', function() {
  this.timeout(30000);
  const orig = {getPluginInstances: pl.getPluginInstances, getPluginInstance: pl.getPluginInstance, delay: util.delay};
  let platform;
  let chandefs;
  let paused;

  beforeEach(() => {
    stub.reset();
    // the network a hold was set on still has its ssid at release
    stub.outputFor("get_network 1 ssid", '"uplink"');
    stub.outputFor("iw phy", IW_CHANNELS);
    stub.outputFor("set_network", "OK");
    platform = new OrangePlatform();
    clearInterval(platform.apStateAutomataTask);
    paused = [];
    platform.pauseAP = (b) => paused.push(b);
    platform._get80211PhyName = async () => "phy1";
    platform.getWpaCliBinPath = async () => "wpa_cli";
    platform._getPrimaryAPInterface = async (b) => b === "5g" ? "wlan5g_a" : "wlan24g_a";
    chandefs = {wlan5g_a: {channel: 108, freq: 5540, width: 80, center1: 5530}};
    platform._getChandef = async (intf) => chandefs[intf] || null;
    platform._getUplinkBSSes = async () => [{bssid: "20:6D:31:00:00:0F", freq: 5320, signal: -50, ssid: "uplink"},
      {bssid: "20:6D:31:00:00:0E", freq: 2432, signal: -40, ssid: "uplink"}];
    pl.getPluginInstances = () => ({});
    pl.getPluginInstance = (category, name) => category === "interface" && name === "wlan0"
      ? {networkConfig: {wpaSupplicant: {networks: [{ssid: "other"}, {ssid: "uplink"}]}}, writeConfigFile: async () => {}} : null;
    util.delay = async () => {};
  });
  afterEach(() => {
    if (platform._uplinkPin)
      clearTimeout(platform._uplinkPin.timer);
    Object.assign(pl, {getPluginInstances: orig.getPluginInstances, getPluginInstance: orig.getPluginInstance});
    util.delay = orig.delay;
  });

  it('silences the 5G AP and holds the switch to the uplink 5G BSS on a channel that needs a CAC', async() => {
    await platform.prepareSelectWifi("wlan0", "uplink", null, "1");
    expect(platform.apStateAutomata.bands["5g"].state).to.equal("STATE_AP_SILENCE");
    expect(paused).to.eql(["5g"]);
    expect(stub.matching("systemctl stop firerouter_hostapd@band_5g").length).to.equal(1);
    expect(stub.matching("set_network 1 bssid 20:6d:31:00:00:0f").length).to.equal(1);
    expect(stub.matching("set_network 1 scan_freq 5320").length).to.equal(1);
    expect(platform._pausedChandef["5g"]).to.include({channel: 108});
  });

  it('holds a network the switch added at runtime by the id it selects', async() => {
    await platform.prepareSelectWifi("wlan0", "uplink", null, "3");
    expect(stub.matching("set_network 3 bssid 20:6d:31:00:00:0f").length).to.equal(1);
    expect(stub.matching("set_network 3 scan_freq 5320").length).to.equal(1);
  });

  it('leaves a network already held to a BSS', async() => {
    stub.outputFor("get_network 1 bssid", "20:6d:31:00:00:0e");
    await platform.prepareSelectWifi("wlan0", "uplink", null, "1");
    expect(stub.matching("set_network 1 bssid 20:6d:31").length).to.equal(0);
  });

  it('releases a hold that failed half way', async() => {
    stub.failOn("set_network 1 scan_freq 5320");
    await platform.prepareSelectWifi("wlan0", "uplink", null, "1");
    await platform._uplinkPinRelease;
    expect(platform._uplinkPin).to.equal(undefined);
    expect(stub.matching("set_network 1 bssid any").length).to.equal(1);
    expect(stub.matching("set_network 1 scan_freq 0").length).to.equal(1);
  });

  it('releases a hold wpa_supplicant rejected', async() => {
    // the first needle a command contains gives its output
    stub.reset();
    // the network a hold was set on still has its ssid at release
    stub.outputFor("get_network 1 ssid", '"uplink"');
    stub.outputFor("iw phy", IW_CHANNELS);
    stub.outputFor("set_network 1 scan_freq 5320", "FAIL");
    stub.outputFor("set_network", "OK");
    await platform.prepareSelectWifi("wlan0", "uplink", null, "1");
    await platform._uplinkPinRelease;
    expect(platform._uplinkPin).to.equal(undefined);
    expect(stub.matching("set_network 1 bssid any").length).to.equal(1);
  });

  it('holds a switch within a silence period to the uplink 5G BSS', async() => {
    platform._enterSilence("5g", null);
    await platform.prepareSelectWifi("wlan0", "uplink", null, "1");
    expect(stub.matching("systemctl stop").length).to.equal(0);
    expect(stub.matching("set_network 1 bssid 20:6d:31:00:00:0f").length).to.equal(1);
    expect(platform.apStateAutomata.bands["5g"].silenceEndTs).to.be.above(Date.now() + 40000);
  });

  it('leaves the AP and the STA alone for a 5G BSS no recent scan saw', async() => {
    const bsses = platform._getUplinkBSSes;
    platform._getUplinkBSSes = async (ssid, bssid, maxAge) => maxAge ? [] : bsses();
    await platform.prepareSelectWifi("wlan0", "uplink", null, "1");
    expect(platform.apStateAutomata.bands["5g"].state).to.equal("STATE_NORMAL");
    expect(stub.matching("systemctl stop").length).to.equal(0);
    expect(stub.matching("set_network").length).to.equal(0);
  });

  it('holds off a configured 5G AP that is not running and holds the STA to the 5G BSS', async() => {
    delete chandefs.wlan5g_a;
    await platform.prepareSelectWifi("wlan0", "uplink", null, "1");
    expect(platform.apStateAutomata.bands["5g"].state).to.equal("STATE_AP_SILENCE");
    expect(stub.matching("systemctl stop firerouter_hostapd@band_5g").length).to.equal(1);
    expect(stub.matching("set_network 1 bssid 20:6d:31:00:00:0f").length).to.equal(1);
  });

  it('leaves the 5G AP alone for a network limited to the 2.4G by scan_freq', async() => {
    stub.outputFor("get_network 1 scan_freq", "2432");
    await platform.prepareSelectWifi("wlan0", "uplink", null, "1");
    expect(platform.apStateAutomata.bands["5g"].state).to.equal("STATE_NORMAL");
    expect(stub.matching("systemctl stop").length).to.equal(0);
    expect(stub.matching("set_network").length).to.equal(0);
  });

  it('reads scan_freq as wpa_cli and the config give it', () => {
    expect(platform._parseScanFreq("2412 2432")).to.eql([2412, 2432]);
    expect(platform._parseScanFreq([2412, 2432])).to.eql([2412, 2432]);
    expect(platform._parseScanFreq(5180)).to.eql([5180]);
    expect(platform._parseScanFreq("FAIL")).to.equal(null);
    expect(platform._parseScanFreq(undefined)).to.equal(null);
  });

  it('holds the STA to the BSS its own switch held the AP off for, not to one a concurrent config apply prepared', async() => {
    const switchAPChannel = platform._switchAPChannelForUplink.bind(platform);
    platform._switchAPChannelForUplink = async (...args) => {
      const result = await switchAPChannel(...args);
      // a config apply preparing the AP for another uplink meanwhile
      await switchAPChannel("other", null, {}, null, {});
      return result;
    };
    await platform.prepareSelectWifi("wlan0", "uplink", null, "1");
    expect(stub.matching("set_network 1 bssid 20:6d:31:00:00:0f").length).to.equal(1);
  });

  it('leaves the 5G AP alone for a network whose scan_freq also allows the 5G', async() => {
    stub.outputFor("get_network 1 scan_freq", "2432 5320");
    await platform.prepareSelectWifi("wlan0", "uplink", null, "1");
    expect(platform.apStateAutomata.bands["5g"].state).to.equal("STATE_NORMAL");
    expect(stub.matching("systemctl stop").length).to.equal(0);
    expect(stub.matching("set_network").length).to.equal(0);
  });

  it('sets up one hold at a time', async() => {
    const order = [];
    platform._pinUplinkBSSLocked = async () => { order.push("apply start"); await new Promise(r => setTimeout(r, 20)); order.push("apply end"); };
    platform._pinRunningUplinkLocked = async () => { order.push("switch"); };
    await Promise.all([platform._pinUplinkBSS("wlan0", {ssid: "uplink"}), platform._pinRunningUplink("wlan0", "uplink", "1", {})]);
    expect(order).to.eql(["apply start", "apply end", "switch"]);
  });

  it('leaves a network alone on release that took the id of the held one, e.g. after a rollback', async() => {
    await platform.prepareSelectWifi("wlan0", "uplink", null, "1");
    stub.reset();
    stub.outputFor("get_network 1 ssid", '"home"');
    await platform._releaseUplinkPin();
    await platform._uplinkPinRelease;
    expect(stub.matching("set_network").length).to.equal(0);
  });

  it('switches the AP instead when the uplink 5G needs no CAC', async() => {
    platform._getUplinkBSSes = async () => [{bssid: "20:6D:31:00:00:0F", freq: 5180, signal: -50, ssid: "uplink"}];
    platform._switchAPChannel = async () => true;
    await platform.prepareSelectWifi("wlan0", "uplink", null);
    expect(platform.apStateAutomata.bands["5g"].state).to.equal("STATE_NORMAL");
    expect(stub.matching("set_network").length).to.equal(0);
  });

  it('comes back on the channel it ran on when the STA joined the other band', async() => {
    platform._pausedChandef["5g"] = {channel: 108, freq: 5540, width: 80, center1: 5530};
    delete chandefs.wlan5g_a;
    chandefs.wlan0 = {channel: 5, freq: 2432, width: 40, center1: 2442};
    platform._hasWifiWAN = () => true;
    const acs = ["interface=wlan5g_a", "ssid2=74", "hw_mode=a", "ht_capab=[LDPC][HT40+][HT40-][SHORT-GI-40]", "channel=0",
      "vht_oper_chwidth=1", ""];
    const kept = platform._hostapdSections(await platform._keepSTAChannel("5g", acs, acs));
    expect(kept["interface=wlan5g_a"]).to.include({channel: "108", vht_oper_chwidth: "1", vht_oper_centr_freq_seg0_idx: "106"});
  });

  it('leaves it to ACS when the channel it ran on needs a CAC by now', async() => {
    platform._pausedChandef["5g"] = {channel: 64, freq: 5320, width: 80, center1: 5290};
    delete chandefs.wlan5g_a;
    platform._hasWifiWAN = () => true;
    const acs = ["interface=wlan5g_a", "ssid2=74", "hw_mode=a", "channel=0", ""];
    expect(await platform._keepSTAChannel("5g", acs, acs)).to.equal(null);
  });
});
