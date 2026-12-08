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
const fs = require('fs');
const os = require('os');
const path = require('path');

const r = require('../../util/firerouter');
const DNSPlugin = require('../../plugins/dns/dns_plugin.js');

describe('DNSPlugin VPN client dns confs', function () {
  describe('_isVPNClientDnsConf', () => {
    it('matches the per VPN client conf', () => {
      expect(DNSPlugin._isVPNClientDnsConf('vc_4ab1c2d3.conf')).to.be.true;
      expect(DNSPlugin._isVPNClientDnsConf('vc_my_profile.conf')).to.be.true;
    });

    it('leaves the route confs and everything else alone', () => {
      for (const name of ['vc_4ab1c2d3_soft.conf', 'vc_4ab1c2d3_hard.conf', 'vc_pbr_4ab1c2d3_hard.conf',
        'vc_4ab1c2d3.conf.bak', 'wan_default.conf', 'policy_1.conf', 'vc_4ab1c2d3'])
        expect(DNSPlugin._isVPNClientDnsConf(name), name).to.be.false;
    });
  });

  describe('removeVPNClientDnsConfs', () => {
    const origFolder = r.getFirewallaUserConfigFolder;
    const origRestart = DNSPlugin.scheduleRestartService;
    let home;
    let restarts;

    beforeEach(() => {
      home = fs.mkdtempSync(path.join(os.tmpdir(), 'vc_conf_'));
      fs.mkdirSync(path.join(home, 'dnsmasq'));
      r.getFirewallaUserConfigFolder = () => home;
      restarts = 0;
      DNSPlugin.scheduleRestartService = () => { restarts++; };
    });

    afterEach(() => {
      r.getFirewallaUserConfigFolder = origFolder;
      DNSPlugin.scheduleRestartService = origRestart;
      fs.rmSync(home, { recursive: true, force: true });
    });

    const write = (name) => fs.writeFileSync(path.join(home, 'dnsmasq', name), 'mark=1$vc_x$*!wan\n');
    const left = () => fs.readdirSync(path.join(home, 'dnsmasq')).sort();

    it('removes only the per VPN client confs and restarts dns once', async () => {
      for (const name of ['vc_a.conf', 'vc_b.conf', 'vc_a_hard.conf', 'vc_pbr_a_soft.conf', 'wan_default.conf'])
        write(name);
      const removed = await DNSPlugin.removeVPNClientDnsConfs();
      expect(removed.sort()).to.eql(['vc_a.conf', 'vc_b.conf']);
      expect(left()).to.eql(['vc_a_hard.conf', 'vc_pbr_a_soft.conf', 'wan_default.conf']);
      expect(restarts).to.equal(1);
    });

    it('does not restart dns when there is nothing to remove', async () => {
      write('vc_a_soft.conf');
      expect(await DNSPlugin.removeVPNClientDnsConfs()).to.eql([]);
      expect(restarts).to.equal(0);
    });

    it('does not throw when the directory is missing', async () => {
      fs.rmSync(path.join(home, 'dnsmasq'), { recursive: true });
      expect(await DNSPlugin.removeVPNClientDnsConfs()).to.eql([]);
      expect(restarts).to.equal(0);
    });
  });
});
