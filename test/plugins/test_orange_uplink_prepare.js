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

// Off-box: the hostapd channel kept across a restart, and the 5G BSS hold of a new uplink's first join

let chai = require('chai');
let expect = chai.expect;

const fs = require('fs');
const stub = require('./stub_exec.js');
const pl = require('../../plugins/plugin_loader.js');
const r = require('../../util/firerouter');
const util = require('../../util/util.js');
const OrangePlatform = stub.load(require.resolve('../../platform/orange/OrangePlatform.js'));

const section = (header, channelLines) => [header, "ssid2=74657374", "hw_mode=a", "ht_capab=[LDPC][HT40+][HT40-]", ...channelLines,
  "vht_oper_chwidth=2", "he_oper_chwidth=2", "eht_oper_chwidth=2", ""];
const ACS = [...section("interface=wlan5g_a", ["channel=0", "chanlist=36 40 128"]), ...section("bss=wlan5g_b", ["channel=0"])];
const FIXED36 = ["interface=wlan5g_a", "ssid2=74657374", "hw_mode=a", "ht_capab=[LDPC][HT40+]", "channel=36",
  "vht_oper_chwidth=2", "vht_oper_centr_freq_seg0_idx=50", "he_oper_chwidth=2", "he_oper_centr_freq_seg0_idx=50",
  "eht_oper_chwidth=2", "eht_oper_centr_freq_seg0_idx=50", ""];

describe('Test Orange AP channel kept across a hostapd restart', function() {
  let platform;
  let chandefs;

  beforeEach(() => {
    stub.reset();
    // the network a hold was set on still has its ssid at release
    stub.outputFor("get_network 1 ssid", '"uplink"');
    platform = new OrangePlatform();
    clearInterval(platform.apStateAutomataTask);
    chandefs = {};
    platform._getChandef = async (intf) => chandefs[intf] || null;
    platform._hasWifiWAN = () => true;
  });

  it('applies an ACS config without a Wi-Fi WAN', async() => {
    platform._hasWifiWAN = () => false;
    chandefs.wlan5g_a = {channel: 36, freq: 5180, width: 160, center1: 5250};
    expect(await platform._keepSTAChannel("5g", ACS, FIXED36)).to.equal(null);
  });

  it('keeps the channel an ACS AP runs on while the STA is on the other band', async() => {
    chandefs.wlan5g_a = {channel: 128, freq: 5640, width: 160, center1: 5570};
    chandefs.wlan0 = {channel: 5, freq: 2432, width: 40, center1: 2442};
    const kept = platform._hostapdSections(await platform._keepSTAChannel("5g", ACS, ACS));
    for (const header of ["interface=wlan5g_a", "bss=wlan5g_b"]) {
      expect(kept[header]).to.include({channel: "128", vht_oper_chwidth: "2", vht_oper_centr_freq_seg0_idx: "114",
        he_oper_centr_freq_seg0_idx: "114", eht_oper_centr_freq_seg0_idx: "114", ht_capab: "[LDPC][HT40-]", ssid2: "74657374"});
      expect(kept[header]).to.not.have.property("chanlist");
    }
  });

  it('keeps the STA channel an ACS AP runs on', async() => {
    chandefs.wlan5g_a = {channel: 36, freq: 5180, width: 160, center1: 5250};
    chandefs.wlan0 = {channel: 36, freq: 5180, width: 160, center1: 5250};
    const kept = platform._hostapdSections(await platform._keepSTAChannel("5g", ACS, ACS));
    expect(kept["interface=wlan5g_a"]).to.include({channel: "36", vht_oper_centr_freq_seg0_idx: "50", ht_capab: "[LDPC][HT40+]"});
  });

  it('keeps the channel and width an ACS AP runs on under a STA of another width on its channel', async() => {
    chandefs.wlan5g_a = {channel: 36, freq: 5180, width: 80, center1: 5210};
    chandefs.wlan0 = {channel: 36, freq: 5180, width: 160, center1: 5250};
    const kept = platform._hostapdSections(await platform._keepSTAChannel("5g", ACS, ACS));
    expect(kept["interface=wlan5g_a"]).to.include({channel: "36", vht_oper_chwidth: "1", vht_oper_centr_freq_seg0_idx: "42"});
  });

  it('takes the keys of a running config on a fixed channel, so the restart can be skipped', async() => {
    chandefs.wlan5g_a = {channel: 36, freq: 5180, width: 160, center1: 5250};
    const kept = await platform._keepSTAChannel("5g", ACS.slice(0, 10), FIXED36);
    expect(platform._hostapdSections(kept)["interface=wlan5g_a"]).to.include({channel: "36", he_oper_centr_freq_seg0_idx: "50", ht_capab: "[LDPC][HT40+]"});
  });

  it('compares a kept config with an ACS running one without the channel keys', async() => {
    chandefs.wlan5g_a = {channel: 128, freq: 5640, width: 160, center1: 5570};
    const kept = await platform._keepSTAChannel("5g", ACS, ACS);
    expect(platform._withoutChannelKeys(kept)).to.eql(platform._withoutChannelKeys(ACS));
    expect(platform._withoutChannelKeys(kept)).to.not.eql(platform._withoutChannelKeys(ACS.map(l => l === "ssid2=74657374" ? "ssid2=6e6577" : l)));
  });

  it('keeps the channel an AP was switched to away from its fixed running config', async() => {
    chandefs.wlan5g_a = {channel: 149, freq: 5745, width: 80, center1: 5775};
    const kept = platform._hostapdSections(await platform._keepSTAChannel("5g", ACS.slice(0, 10), FIXED36));
    expect(kept["interface=wlan5g_a"]).to.include({channel: "149", vht_oper_chwidth: "1", vht_oper_centr_freq_seg0_idx: "155", ht_capab: "[LDPC][HT40+]"});
  });

  it('sees an AP that is no longer in its bridge', async() => {
    const lines = ["interface=fwtestnone0", "bridge=br1", "channel=36", ""];
    expect(await platform._areAPsBridged(lines)).to.equal(false);
    expect(await platform._areAPsBridged(["interface=fwtestnone0", "channel=36", ""])).to.equal(true);
  });

  it('keeps the 40 MHz short guard interval of a running 2.4G config on the live channel, so the restart can be skipped', async() => {
    const running24 = ["interface=wlan24g_a", "ssid2=74657374", "hw_mode=g", "ht_capab=[LDPC][SHORT-GI-20][SHORT-GI-40][HT40+]", "channel=5",
      "vht_oper_chwidth=0", "he_oper_chwidth=0", ""];
    const acs24 = ["interface=wlan24g_a", "ssid2=74657374", "hw_mode=g", "ht_capab=[LDPC][SHORT-GI-20]", "channel=0", "acs_num_scans=2",
      "vht_oper_chwidth=0", "he_oper_chwidth=0", ""];
    chandefs.wlan24g_a = {channel: 5, freq: 2432, width: 40, center1: 2442};
    chandefs.wlan0 = {channel: 36, freq: 5180, width: 160, center1: 5250};
    const kept = await platform._keepSTAChannel("2.4g", acs24, running24);
    expect(platform._hostapdSections(kept)["interface=wlan24g_a"].ht_capab).to.equal("[LDPC][SHORT-GI-20][SHORT-GI-40][HT40+]");
    expect(platform._withoutChannelKeys(kept)).to.eql(platform._withoutChannelKeys(running24));
  });

  it('keeps nothing for a fixed channel, a stopped AP or an AP off the STA channel', async() => {
    chandefs.wlan5g_a = {channel: 36, freq: 5180, width: 160, center1: 5250};
    expect(await platform._keepSTAChannel("5g", FIXED36.map(l => l === "channel=36" ? "channel=149" : l), FIXED36)).to.equal(null);
    chandefs.wlan0 = {channel: 149, freq: 5745, width: 80, center1: 5775};
    expect(await platform._keepSTAChannel("5g", ACS, ACS)).to.equal(null);
    delete chandefs.wlan5g_a;
    delete chandefs.wlan0;
    expect(await platform._keepSTAChannel("5g", ACS, ACS)).to.equal(null);
  });
});

const LIST_7_8 = "network id / ssid / bssid / flags\n7\tother\tany\t\n8\tuplink\tany\t[CURRENT]\n";

describe('Test Orange 5G BSS hold of a new uplink', function() {
  const orig = {getPluginInstance: pl.getPluginInstance};
  const intf = "wlantest";
  const confPath = `${r.getUserConfigFolder()}/wpa_supplicant/${intf}.conf`;
  let platform;
  let rewrites;

  const writeConf = async () => {
    const ssid = async (name) => `\tssid=${await util.generateWpaSupplicantConfig("ssid", {ssid: name})}`;
    fs.writeFileSync(confPath, ["ctrl_interface=x", "network={", await ssid("other"), "}", "network={", await ssid("uplink"), "}", ""].join("\n"));
  };

  beforeEach(async () => {
    stub.reset();
    // wpa_supplicant gives new ids on every read of the file, they no longer follow the positions
    stub.outputFor("list_networks", LIST_7_8);
    // the network a hold was set on still has its ssid at release
    stub.outputFor("get_network 8 ssid", '"uplink"');
    fs.mkdirSync(`${r.getUserConfigFolder()}/wpa_supplicant`, {recursive: true});
    await writeConf();
    platform = new OrangePlatform();
    clearInterval(platform.apStateAutomataTask);
    platform.getWpaCliBinPath = async () => "wpa_cli";
    platform._dropPinFromFile = async () => {};
    platform._getPrimaryAPInterface = async () => "wlan5g_a";
    platform._getChandef = async () => ({channel: 36, freq: 5180, width: 160, center1: 5250});
    platform._getUplinkBSSes = async () => [{bssid: "20:6D:31:00:00:0E", freq: 2432, signal: -40, ssid: "uplink"},
      {bssid: "20:6D:31:00:00:0F", freq: 5180, signal: -60, ssid: "uplink"}];
    rewrites = 0;
    pl.getPluginInstance = (category, name) => category === "interface" && name === intf
      ? {networkConfig: {wpaSupplicant: {networks: [{ssid: "other"}, {ssid: "uplink"}]}}, writeConfigFile: async () => { rewrites++; await writeConf(); }} : null;
  });
  afterEach(() => {
    if (platform._uplinkPin)
      clearTimeout(platform._uplinkPin.timer);
    pl.getPluginInstance = orig.getPluginInstance;
    fs.unlinkSync(confPath);
  });

  it('holds the new network to its 5G BSS and channel', async() => {
    await platform._pinUplinkBSS(intf, {ssid: "uplink"});
    expect(fs.readFileSync(confPath, "utf8")).to.contain("\tbssid=20:6d:31:00:00:0f\n\tscan_freq=5180\n}");
    expect(platform._uplinkPin.index).to.equal(1);
    expect(platform._uplinkPin.id).to.equal(undefined);
  });

  it('holds the changed one of two networks with the same SSID', async() => {
    const ssid = `\tssid=${await util.generateWpaSupplicantConfig("ssid", {ssid: "uplink"})}`;
    fs.writeFileSync(confPath, ["network={", ssid, "\tpsk=1", "}", "network={", ssid, "\tpsk=2", "}", ""].join("\n"));
    pl.getPluginInstance = () => ({networkConfig: {wpaSupplicant: {networks: [{ssid: "uplink", password: "1"}, {ssid: "uplink", password: "2"}]}}});
    await platform._pinUplinkBSS(intf, {ssid: "uplink", password: "2"});
    expect(platform._uplinkPin.index).to.equal(1);
    expect(fs.readFileSync(confPath, "utf8")).to.contain(`${ssid}\n\tbssid=20:6d:31:00:00:0f\n\tscan_freq=5180\n\tpsk=2`);
  });

  it('keeps the hold while another saved network connects', async() => {
    await platform._pinUplinkBSS(intf, {ssid: "uplink"});
    platform._followSTAChannel = async () => {};
    // the positions of the networks are ids no more
    for (const id of ["7", "1"]) {
      await platform.onEvent("EVENT_WPA_CONNECTED", {pid: "[1]", bssid: "20:6d:31:00:00:01", id});
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(platform._uplinkPin, id).to.not.equal(undefined);
    }
    await platform.onEvent("EVENT_WPA_CONNECTED", {pid: "[1]", bssid: "20:6d:31:00:00:0f", id: "8"});
    await new Promise(resolve => setTimeout(resolve, 20));
    await platform._uplinkPinRelease;
    expect(platform._uplinkPin).to.equal(undefined);
  });

  it('drops the hold from the file once wpa_supplicant has read it', async() => {
    const origDelay = util.delay;
    util.delay = async () => {};
    delete platform._dropPinFromFile;
    platform._dropPinFromFile = async () => {};
    await platform._pinUplinkBSS(intf, {ssid: "uplink"});
    delete platform._dropPinFromFile;
    stub.outputFor("get_network 8 bssid", "20:6d:31:00:00:0f");
    await platform._dropPinFromFile(platform._uplinkPin);
    util.delay = origDelay;
    expect(rewrites).to.equal(1);
    expect(fs.readFileSync(confPath, "utf8")).to.not.contain("bssid=");
    // the id wpa_supplicant read the hold under
    expect(platform._uplinkPin.id).to.equal("8");
  });

  it('writes the next hold after a pending drop from the file', async() => {
    let finishWrite;
    platform._uplinkPinFileWrite = new Promise(resolve => { finishWrite = resolve; }).then(() => writeConf());
    const pinning = platform._pinUplinkBSS(intf, {ssid: "uplink"});
    await new Promise(resolve => setTimeout(resolve, 50));
    finishWrite();
    await pinning;
    expect(fs.readFileSync(confPath, "utf8")).to.contain("\tbssid=20:6d:31:00:00:0f\n\tscan_freq=5180\n}");
  });

  it('holds nothing when the AP runs on another channel, e.g. a DFS channel it could not switch to', async() => {
    platform._getChandef = async () => ({channel: 149, freq: 5745, width: 80, center1: 5775});
    await platform._pinUplinkBSS(intf, {ssid: "uplink"});
    expect(platform._uplinkPin).to.equal(undefined);
  });

  it('releases a hold left by a restart of firerouter once, after the config applied at start', async() => {
    platform.getWifiClientInterface = () => intf;
    const origTs = pl.getLastAppliedTimestamp;
    pl.getLastAppliedTimestamp = () => null;
    await platform._clearStaleUplinkHold();
    expect(rewrites).to.equal(0);
    pl.getLastAppliedTimestamp = () => Date.now() / 1000;
    stub.outputFor("get_network 8 bssid", "20:6d:31:00:00:0f");
    stub.outputFor("get_network 8 scan_freq", "5180");
    stub.outputFor("get_network 7", "FAIL");
    await platform._clearStaleUplinkHold();
    await platform._clearStaleUplinkHold();
    expect(rewrites).to.equal(1);
    expect(stub.matching("set_network 8 bssid any").length).to.equal(1);
    expect(stub.matching("set_network 8 scan_freq 0").length).to.equal(1);
    expect(stub.matching("set_network 7").length).to.equal(0);
    pl.getLastAppliedTimestamp = origTs;
  });

  it('leaves stale holds alone while wpa_supplicant runs other networks than the config, e.g. one a switch added', async() => {
    platform.getWifiClientInterface = () => intf;
    const origTs = pl.getLastAppliedTimestamp;
    pl.getLastAppliedTimestamp = () => Date.now() / 1000;
    stub.outputFor("list_networks", LIST_7_8 + "9\tadded\tany\t\n");
    stub.outputFor("get_network", "20:6d:31:00:00:0f");
    await platform._clearStaleUplinkHold();
    expect(stub.matching("set_network").length).to.equal(0);
    pl.getLastAppliedTimestamp = origTs;
  });

  it('holds nothing without a usable 5G BSS or with a BSSID set by the user', async() => {
    platform._getUplinkBSSes = async () => [{bssid: "20:6D:31:00:00:0E", freq: 2432, signal: -40, ssid: "uplink"}];
    await platform._pinUplinkBSS(intf, {ssid: "uplink"});
    await platform._pinUplinkBSS(intf, {ssid: "uplink", bssid: "20:6d:31:00:00:0e"});
    await platform._pinUplinkBSS(intf, {ssid: "uplink", scan_freq: "2432"});
    expect(platform._uplinkPin).to.equal(undefined);
    expect(fs.readFileSync(confPath, "utf8")).to.not.contain("bssid=");
  });

  it('releases the hold once connected, without reassociating', async() => {
    await platform._pinUplinkBSS(intf, {ssid: "uplink"});
    await platform._releaseUplinkPin();
    expect(stub.matching("set_network 8 bssid any").length).to.equal(1);
    expect(stub.matching("set_network 8 scan_freq 0").length).to.equal(1);
    expect(stub.matching("set_network 1 ").length).to.equal(0);
    expect(stub.matching("reassociate").length).to.equal(0);
    expect(rewrites).to.equal(1);
  });

  it('reassociates after the timeout when not connected', async() => {
    stub.outputFor("status", "wpa_state=SCANNING\n");
    await platform._pinUplinkBSS(intf, {ssid: "uplink"});
    await platform._releaseUplinkPin(true);
    expect(stub.matching("reassociate").length).to.equal(1);
  });

  it('does not reassociate after the timeout when the held network is gone, e.g. after a reconfigure', async() => {
    stub.outputFor("status", "wpa_state=DISCONNECTED\n");
    await platform._pinUplinkBSS(intf, {ssid: "uplink"});
    stub.outputFor("get_network 8 ssid", "FAIL");
    await platform._releaseUplinkPin(true);
    expect(stub.matching("reassociate").length).to.equal(0);
    expect(stub.matching("set_network 8 bssid any").length).to.equal(0);
  });

  it('releases the hold for a restoring switch without reassociating', async() => {
    stub.outputFor("status", "wpa_state=DISCONNECTED\n");
    await platform._pinUplinkBSS(intf, {ssid: "uplink"});
    await platform.releaseSwitchHold(intf);
    expect(platform._uplinkPin).to.equal(undefined);
    expect(stub.matching("set_network 8 bssid any").length).to.equal(1);
    expect(stub.matching("reassociate").length).to.equal(0);
  });

  it('returns to a restoring switch only once a release under way is done', async() => {
    stub.outputFor("status", "wpa_state=SCANNING\n");
    await platform._pinUplinkBSS(intf, {ssid: "uplink"});
    platform._releaseUplinkPin(true);
    await platform.releaseSwitchHold(intf);
    expect(stub.matching("reassociate").length).to.equal(1);
  });

  it('writes the hold of the next uplink after the previous release rewrote the file', async() => {
    await platform._pinUplinkBSS(intf, {ssid: "uplink"});
    await platform._pinUplinkBSS(intf, {ssid: "uplink"});
    expect(rewrites).to.equal(1);
    expect(fs.readFileSync(confPath, "utf8")).to.contain("\tbssid=20:6d:31:00:00:0f\n\tscan_freq=5180\n}");
  });
});
