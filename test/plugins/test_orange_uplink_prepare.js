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

// Off-box: the hostapd channel kept across a restart

let chai = require('chai');
let expect = chai.expect;

const stub = require('./stub_exec.js');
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
