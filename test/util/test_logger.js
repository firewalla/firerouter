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

  it('should redact WPS PINs and the other hostapd credentials in a plugin config', () => {
    const config = {
      params: {
        ssid: "home", wps_state: 2, ap_pin: "12345670", wps_nfc_dev_pw: "S3cret-nfc-pw", wps_nfc_dh_privkey: "S3cret-nfc-dh",
        multi_ap_backhaul_wpa_passphrase: "S3cret-backhaul", multi_ap_backhaul_wpa_psk: "S3cret-backhaul-psk",
        dpp_netaccesskey: "S3cret-dpp", mka_cak: "S3cret-cak", mka_ckn: "S3cret-ckn", private_key_passwd2: "S3cret-pk2",
        pac_opaque_encr_key: "S3cret-pac", radius_auth_req_attr: "1:s:S3cret-user", radius_acct_req_attr: ["1:s:S3cret-acct"],
        radius_server_tls_private_key_passwd: "S3cret-radsec-server", sae_pw_id_key: "S3cret-pwid", sae_password_id: "S3cret-user-id",
        alt_sae_password_ids: "S3cret-alias1,S3cret-alias2"
      }
    };
    const out = logged("Network config of hostapd-->wlan0 changed", config);
    expect(out).to.not.match(/S3cret|12345670/);
    expect(out).to.include("home");
    expect(out).to.include("wps_state");
  });

  it('should redact credentials carried among the options of one value, and padded key names', () => {
    const config = {
      params: { ssid: "home", auth_server_private_key_passwd: "S3cret-radsec", acct_server_private_key_passwd: "S3cret-radsec2" },
      wpaSupplicantGlobal: { ext_password_backend: "test:pw0=S3cret-ext" },
      wpaSupplicant: {
        networks: [
          { ssid: "wps", key_mgmt: "WPS", phase1: "pin=S3cret0001 new_key=S3cret-newkey dev_pw_id=4" },
          { ssid: "token", key_id: "pkcs11:token=box;object=key;pin-value=S3cret-pin", phase1: "peaplabel=0", eap: "PEAP" },
          { ssid: "token2", cert_id: "pkcs11:token=box?pin-value=S3cret?pin2&module-name=p11" },
          { ssid: "token3", key_id: "706b637331313a746f6b656e3d626f783b6f626a6563743d6b65793f70696e2d76616c75653d5333637265742d686578", ca_cert_id: "pkcs11:token=box?pin-value=S3cret with spaces" },
          { ssid: "sim", imsi_identity: "S3cret-imsi", " pin": "S3cret-padded" },
          { ssid: "escaped", key_id: "pkcs11:token=box?pin\\x2dvalue=S3cret-esc", cert2_id: "706b637331313a S3cret" },
          { ssid: "wps2", key_mgmt: "WPS", phase1: ["pin=S3cret0002"] },
          { ssid: "wps3", key_mgmt: "WPS", phase1: "dev_pw_id=4 xpin=S3cret0003 ynew_key=S3cret-nk" },
          { ssid: "wps4", key_mgmt: "WPS", " phase1": "p\\x69n=S3cret0004" },
          { ssid: "inner", key_id2: "S3cret-k2", cert_id2: "S3cret-c2", ca_cert_id2: "S3cret-ca2", machine_key_id: "S3cret-mk",
            machine_cert_id: "S3cret-mc", machine_ca_cert_id: "S3cret-mca" },
          { ssid: "teap2", machine_private_key: "S3cret-mpk-uri", machine_client_cert: "S3cret-mcc", machine_ca_cert: "S3cret-mca2",
            private_key2: "S3cret-pk2-uri", subject_match: "P\\x6bcs11:token=box?pin\\055value=S3cret-escaped" }
        ]
      }
    };
    const out = logged("Network config of interface-->wlan0 changed", config);
    expect(out).to.not.match(/S3cret/);
    expect(out).to.include("PEAP");
    expect(out).to.not.match(/pkcs11|706b637331313a74/);
    expect(out).to.include("key_id: '*** redacted ***'");
  });

  it('should redact wpa_supplicant network secrets in a plugin config', () => {
    const config = {
      wpaSupplicant: {
        networks: [
          { ssid: "office", key_mgmt: "WPA-EAP", identity: "alice", password: "S3cret-eap", private_key_passwd: "S3cret-pk", private_key2_passwd: "S3cret-pk2" },
          { ssid: "cafe", psk: "S3cret-psk" },
          { ssid: "wpa3", sae_password: "S3cret-sae" },
          { ssid: "card", pin: "S3cret-pin", pin2: "S3cret-pin2", pcsc_pin: "S3cret-pcsc" },
          { ssid: "teap", machine_identity: "S3cret-mid", machine_password: "S3cret-mpw", machine_private_key_passwd: "S3cret-mpk", machine_pin: "S3cret-mpin" },
          { ssid: "list", psk_list: ["S3cret-list"] }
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

  it('should not print anything past the depth limit of a full network config', () => {
    const config = {
      interface: {
        wlan: { wlan0: { wpaSupplicant: { networks: [{ ssid: "deep", psk: "S3cret-deep" }] } } },
        wireguard: { wg0: { peers: [{ presharedKey: "S3cret-deep-wg" }] } }
      },
      hostapd: { wlan0: { params: { wpa_passphrase: "S3cret-hostapd" } } }
    };
    const out = logged("Converted effective config", config);
    expect(out).to.not.include("S3cret");
    expect(out).to.include("[Array]");
  });

  it('should leave messages, plain values and non-secret keys as they are', () => {
    const out = logged("Setting hwaddr of iface", "eth0", 42, { mtu: 1500, keyMgmt: "WPA-PSK" });
    expect(out).to.include("Setting hwaddr of iface eth0 42");
    expect(out).to.include("1500");
    expect(out).to.include("WPA-PSK");
  });
});
