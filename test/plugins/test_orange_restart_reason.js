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
const OrangePlatform = stub.load(require.resolve('../../platform/orange/OrangePlatform.js'));

describe('Test Orange hostapd restart reason', function() {
  let platform;

  beforeEach(() => {
    stub.reset();
    platform = new OrangePlatform();
    clearInterval(platform.apStateAutomataTask);
    platform._areAPsBridged = async () => true;
  });

  it('should hide the credentials in the hostapd config diff it logs', async () => {
    const running = ["interface=wlan5g_a", "ssid=home", "ap_pin=12345670", "wpa_passphrase=S3cret-pass",
      "r0kh=02:00:00:00:00:01 nas1.example.com S3cret0001", "radius_das_client=192.0.2.1 S3cret-das", "channel=36",
      "auth_server_client_cert=pkcs11:token=ap;pin-value=S3cret-tok1"];
    const next = ["interface=wlan5g_a", "ssid=office", "ap_pin=76543210", "wpa_passphrase=S3cret-pass2",
      "r0kh=02:00:00:00:00:02 nas2.example.com S3cret0002", "radius_das_client=192.0.2.1 S3cret-das2", "channel=36",
      "auth_server_client_cert=pkcs11:token=ap;pin-value=S3cret-tok2"];
    const reason = await platform._keptRestartReason("5g", next, running);
    expect(reason).to.not.match(/12345670|76543210|S3cret|nas[12]/);
    for (const key of ["ap_pin", "wpa_passphrase", "r0kh", "radius_das_client"])
      expect(reason).to.include(`${key}: (hidden)`);
    expect(reason).to.include("ssid: home -> office");
    expect(reason).to.include("auth_server_client_cert: pkcs11:token=ap;pin-value=*** redacted *** -> pkcs11:token=ap;pin-value=*** redacted ***");
  });
});
