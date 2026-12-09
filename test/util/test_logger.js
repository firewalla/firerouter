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

const chai = require('chai');
const expect = chai.expect;

const { argumentsToString } = require('../../util/logger.js');

// what a log call with these arguments writes, without the colour codes
function logged(...args) {
  return argumentsToString(args).replace(/\x1b\[[0-9;]*m/g, "");
}

describe('Test logger redaction', function() {

  it('should redact hostapd passphrases and keys in a plugin config', () => {
    const config = {
      params: {
        ssid: "home", wpa_passphrase: "S3cret-pass", wpa_psk: "a1b2c3d4e5f6", sae_password: "S3cret-sae",
        wep_key0: "S3cret-wep0", wep_key1: "S3cret-wep1", wep_key2: "S3cret-wep2", wep_key3: "S3cret-wep3",
        auth_server_shared_secret: "S3cret-radius-auth", acct_server_shared_secret: "S3cret-radius-acct",
        channel: 36
      }
    };
    const out = logged("Network config of hostapd-->wlan0 changed", config);
    expect(out).to.not.match(/S3cret|a1b2c3d4e5f6/);
    expect(out).to.include("home");
    expect(out).to.include("36");
  });

  it('should redact wpa_supplicant network secrets in a plugin config', () => {
    const config = {
      wpaSupplicant: {
        networks: [
          { ssid: "office", key_mgmt: "WPA-EAP", identity: "alice", password: "S3cret-eap", private_key_passwd: "S3cret-pk", private_key2_passwd: "S3cret-pk2" },
          { ssid: "cafe", psk: "S3cret-psk" },
          { ssid: "wpa3", sae_password: "S3cret-sae" }
        ]
      }
    };
    const out = logged("Network config of interface-->wlan0 changed", config);
    expect(out).to.not.match(/S3cret|alice/);
    expect(out).to.include("office");
  });

  it('should redact pppoe usernames along with their passwords', () => {
    const out = logged("Network config of interface-->pppoe0 changed", { username: "alice@isp.example", password: "S3cret-ppp", mtu: 1492 });
    expect(out).to.not.match(/S3cret|alice/);
    expect(out).to.include("1492");
  });

  it('should redact wireguard private and preshared keys', () => {
    const config = {
      privateKey: "S3cret-private", listenPort: 51820,
      peers: [{ publicKey: "peer-public-key", presharedKey: "S3cret-preshared", allowedIPs: ["10.0.0.2/32"] }]
    };
    const out = logged("Network config of interface-->wg0 changed", config);
    expect(out).to.not.include("S3cret");
    expect(out).to.include("peer-public-key");
  });

  it('should redact secrets at any depth of a full network config and still print the rest', () => {
    const config = {
      interface: {
        wlan: { wlan0: { wpaSupplicant: { networks: [{ ssid: "deep", psk: "S3cret-deep" }] } } },
        wireguard: { wg0: { peers: [{ presharedKey: "S3cret-deep-wg" }] } }
      },
      hostapd: { wlan0: { params: { wpa_passphrase: "S3cret-hostapd" } } }
    };
    const out = logged("Converted effective config", config);
    expect(out).to.not.include("S3cret");
    expect(out).to.include("deep");
    expect(out).to.not.include("[Array]");
  });

  it('should mask every passphrase in a psks list and keep its shape', () => {
    const out = logged("Network config of hostapd-->wlan0 changed", { params: { psks: ["S3cret-a", "S3cret-b"], ssid: "home" } });
    expect(out).to.not.include("S3cret");
    expect(out.match(/\*\*\* redacted \*\*\*/g)).to.have.lengthOf(2);
  });

  it('should not change the object it logs', () => {
    const config = { ssid: "home", psk: "S3cret", nested: { password: "S3cret2" } };
    logged("config", config);
    expect(config).to.eql({ ssid: "home", psk: "S3cret", nested: { password: "S3cret2" } });
  });

  it('should redact secret fields of errors and class instances', () => {
    class Network { constructor() { this.ssid = "home"; this.psk = "S3cret-instance"; } }
    const err = new Error("apply failed");
    err.password = "S3cret-error";
    const out = logged("failed", new Network(), err);
    expect(out).to.not.include("S3cret");
    expect(out).to.include("home");
    expect(out).to.include("apply failed");
  });

  it('should handle circular references without printing a secret', () => {
    const config = { ssid: "home", psk: "S3cret" };
    config.self = config;
    const out = logged("config", config);
    expect(out).to.not.include("S3cret");
    expect(out).to.include("[Circular]");
  });

  it('should drop an object too large to redact instead of printing it', () => {
    const big = { networks: Array.from({ length: 20000 }, (_, i) => ({ id: i })), psk: "S3cret" };
    const out = logged("config", big);
    expect(out).to.not.include("S3cret");
    expect(out).to.include("too large to redact");
  });

  it('should count plain values against the size limit', () => {
    const out = logged("config", { allowedIPs: Array.from({ length: 20000 }, (_, i) => `10.0.${i >> 8}.${i & 255}/32`) });
    expect(out).to.include("too large to redact");
  });

  it('should not log an argument it fails to redact, and keep the others', () => {
    const bad = { psk: "S3cret", get boom() { throw new Error("getter"); }, toString() { return this.psk; } };
    const out = logged("config", bad, { mtu: 1500 });
    expect(out).to.not.include("S3cret");
    expect(out).to.include("failed to redact");
    expect(out).to.include("1500");
  });

  it('should leave out functions and the fields they carry', () => {
    class Plugin {}
    Plugin.secretState = { psk: "S3cret-static" };
    const out = logged("Plugin initialized", [{ config_path: "interface.wlan", c: Plugin }]);
    expect(out).to.not.include("S3cret");
    expect(out).to.not.include("class Plugin");
    expect(out).to.include("interface.wlan");
  });

  it('should leave messages, plain values and non-secret keys as they are', () => {
    const out = logged("Setting hwaddr of iface", "eth0", 42, { mtu: 1500, keyMgmt: "WPA-PSK" });
    expect(out).to.include("Setting hwaddr of iface eth0 42");
    expect(out).to.include("1500");
    expect(out).to.include("WPA-PSK");
  });
});
