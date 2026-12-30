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

const path = require('path');
// config.js reads config/config.json from here, resolve it from this checkout so the suite also runs off-device
process.env.FIREROUTER_HOME = process.env.FIREROUTER_HOME || path.resolve(__dirname, '../..');

const EventEmitter = require('events');
const expect = require('chai').expect;
const cpp = require('child-process-promise');
const pl = require('../../platform/PlatformLoader.js');
const ns = require('../../core/network_setup.js');
const wpaCliUtil = require('../../util/wpa_cli.js');
const util = require('../../util/util.js');

// as wpa_supplicant does on reconfigure: the networks of the file again, none current, each under a new id
const RELOAD = (list) => list.split('\n').filter(Boolean).map(line => {
  const [id, ssid, bssid] = line.split('\t');
  return [String(Number(id) + 10), ssid, bssid, ''].join('\t');
}).join('\n') + '\n';

const EVENT = (id, reason) => `<3>CTRL-EVENT-SSID-TEMP-DISABLED id=${id} ssid="lab" auth_failures=1 duration=10 reason=${reason}`;

describe('Test switchWifi early failure', function() {
  this.timeout(15000);

  let ncm, calls, monitor, hooks, origGetInterface, getInterfaceArgs, origDelay;

  before(() => {
    // network_config_mgr captures exec, execFile, the platform and the wpa_cli helper at load, so load
    // a private copy with the fakes in place and leave the shared cached copy alone
    const ncmPath = require.resolve('../../core/network_config_mgr.js');
    const cached = require.cache[ncmPath];
    const orig = { exec: cpp.exec, execFile: cpp.execFile, platform: pl.platform, spawn: wpaCliUtil.spawnWpaCliInteractive };

    cpp.exec = async (cmd) => {
      calls.push(`exec: ${cmd}`);
      if (cmd.includes('list_networks'))
        return { stdout: hooks.list, stderr: '' };
      if (cmd.includes(' status'))
        return { stdout: hooks.completed ? 'wpa_state=COMPLETED\n' : 'wpa_state=SCANNING\n', stderr: '' };
      return { stdout: '', stderr: '' };
    };
    cpp.execFile = async (file, args) => {
      const cmd = [file].concat(args).join(' ');
      calls.push(cmd);
      if (hooks.onCommand)
        hooks.onCommand(cmd);
      if (cmd.endsWith(' reconfigure'))
        hooks.list = hooks.reloaded !== null ? hooks.reloaded : RELOAD(hooks.list);
      const selected = cmd.match(/ select_network (\d+)$/);
      if (selected)
        hooks.selected = selected[1];
      const setBssid = cmd.match(/ set_network (\d+) bssid (\S+)$/);
      if (setBssid && !hooks.replyFail.some(c => `${cmd} `.includes(` ${c} `)))
        hooks.bssids[setBssid[1]] = setBssid[2];
      const get = cmd.match(/ get_network (\d+) (ssid|bssid)$/);
      if (get) {
        const line = hooks.list.split('\n').find(l => l.split('\t')[0] === get[1]);
        if (get[2] === 'bssid')
          return { stdout: `${hooks.bssids[get[1]] || (line ? line.split('\t')[2] : 'FAIL')}\n`, stderr: '' };
        const name = line ? util.parseEscapedString(line.split('\t')[1]) : null;
        return { stdout: name === null ? 'FAIL\n' : /^[\x20-\x7e]*$/.test(name) ? `"${name}"\n` : `${Buffer.from(name).toString('hex')}\n`, stderr: '' };
      }
      if (cmd.endsWith(' -i wlan0 status'))
        return { stdout: `bssid=${hooks.bssid}\n${hooks.freq ? `freq=${hooks.freq}\n` : ''}wpa_state=${hooks.completed ? 'COMPLETED' : 'SCANNING'}\nid=${hooks.selected}\n`, stderr: '' };
      if (hooks.failSet && cmd.includes(' set_network '))
        throw new Error('FAIL');
      // as a failed run reports itself: the command line in the message, the exit status in code
      if (hooks.exitSet && cmd.includes(` set_network 1 ${hooks.exitSet} `))
        throw Object.assign(new Error(`Command failed: ${cmd}`), { code: 255 });
      if (hooks.failSelect && cmd.includes(' select_network '))
        throw new Error('FAIL');
      // as wpa_cli does: exit 0 with the controller's FAIL reply
      if (hooks.replyFail.some(c => `${cmd} `.includes(` ${c} `)))
        return { stdout: 'FAIL\n', stderr: '' };
      return { stdout: cmd.endsWith('add_network') ? '1\n' : 'OK\n', stderr: '' };
    };
    pl.platform = {
      getWpaCliBinPath: async () => '/sbin/wpa_cli',
      prepareSwitchWifi: async () => {},
      prepareSelectWifi: async (intf, ssid, bssid, networkId, freq) => {
        calls.push(`prepareSelectWifi ${ssid} ${bssid}`);
        hooks.prepared.push(`${ssid} ${bssid} ${networkId}`);
        hooks.preparedFreqs.push(freq);
        if (hooks.failPrepare)
          throw new Error('prepare failed');
        return hooks.disconnected;
      },
      onSwitchWifiFinished: async (intf, kept) => { calls.push(`onSwitchWifiFinished ${intf} ${kept}`); },
      releaseSwitchHold: async (intf) => {
        calls.push(`releaseSwitchHold ${intf}`);
        if (hooks.failRelease)
          throw new Error('release failed');
      },
      needResetLinkBeforeSwitchWifi: () => false,
      setDFSScanState: async () => {},
    };
    wpaCliUtil.spawnWpaCliInteractive = (opts) => {
      const child = new EventEmitter();
      calls.push('spawn monitor');
      monitor = { opts, child, writes: [], quits: 0 };
      return {
        child,
        write: (cmd) => {
          monitor.writes.push(cmd);
          if (cmd === 'ping' && hooks.pong)
            setImmediate(() => opts.onLine('> PONG'));
        },
        quit: () => { monitor.quits++; },
      };
    };

    delete require.cache[ncmPath];
    try {
      ncm = require(ncmPath);
    } finally {
      require.cache[ncmPath] = cached;
      cpp.exec = orig.exec;
      cpp.execFile = orig.execFile;
      pl.platform = orig.platform;
      wpaCliUtil.spawnWpaCliInteractive = orig.spawn;
    }

    // the wait for the previous uplink to come back
    origDelay = util.delay;
    // still yields to timers, so loops that wait on the clock keep going
    util.delay = () => new Promise(resolve => setImmediate(resolve));
    origGetInterface = ns.getInterface;
    ns.getInterface = async (intf, withState) => {
      getInterfaceArgs.push(withState);
      return { config: { enabled: true, meta: { type: 'wan' }, wpaSupplicant: {} } };
    };
  });

  after(() => {
    ns.getInterface = origGetInterface;
    util.delay = origDelay;
  });

  beforeEach(() => {
    getInterfaceArgs = [];
    calls = [];
    monitor = null;
    hooks = { pong: true, completed: false, onCommand: null, failSet: false, failSelect: false, disconnected: false, replyFail: [], list: '0\tOld\tany\t[CURRENT]\n', reloaded: null, selected: null, prepared: [], preparedFreqs: [], failPrepare: false, bssid: '00:00:00:00:00:00', bssids: {} };
  });

  const emitLater = (line) => setTimeout(() => monitor.opts.onLine(line), 20);

  it('should read only the interface config, not its state', async () => {
    hooks.list = '0\tlab\tany\t[CURRENT]\n';
    hooks.completed = true;
    await ncm.switchWifi('wlan0', 'lab', { key_mgmt: 'NONE' });
    expect(getInterfaceArgs).to.eql([false]);
    expect(calls.filter(c => c.startsWith('onSwitchWifiFinished'))).to.eql([]);
  });

  it('should tell the platform a successful test only switch did not keep its uplink once it is reverted', async () => {
    hooks.list = '0\tOld\tany\t[CURRENT]\n1\tlab\tany\t\n';
    hooks.onCommand = (cmd) => { if (cmd.endsWith('select_network 1')) hooks.completed = true; };
    const result = await ncm.switchWifi('wlan0', 'lab', { key_mgmt: 'NONE' }, true);
    expect(result).to.eql([]);
    const restored = calls.map(c => c.endsWith(' -i wlan0 select_network 10')).lastIndexOf(true);
    expect(restored).to.be.above(-1);
    expect(calls.indexOf('onSwitchWifiFinished wlan0 false')).to.be.above(restored);
  });

  it('should fail right after a TEMP-DISABLED event for the selected network and restore', async () => {
    hooks.onCommand = (cmd) => {
      if (cmd.endsWith('select_network 1'))
        emitLater(EVENT(1, 'WRONG_KEY'));
    };
    const start = Date.now();
    const result = await ncm.switchWifi('wlan0', 'lab', { key_mgmt: 'NONE' });

    expect(result).to.eql(['WRONG_KEY']);
    expect(Date.now() - start).to.be.below(2000, 'should not wait for the 3s poll or the 30s timeout');
    expect(monitor.opts.completeLines).to.equal(true);
    expect(monitor.writes).to.eql(['ping']);
    expect(monitor.quits).to.equal(1);
    expect(ncm.isSwitchingWifi()).to.equal(false);

    const wpa = calls.filter(c => c.startsWith('sudo /sbin/wpa_cli') && !c.endsWith(' status')).map(c => c.split(' -i wlan0 ')[1]);
    expect(wpa).to.eql([
      'add_network',
      'disable_network 1',
      'set_network 1 key_mgmt NONE',
      'set_network 1 ssid 6c6162',
      'select_network 1',
      // restore: back to the previous network under the id it has after reconfigure, re-enable the others
      'disconnect',
      'reconfigure',
      'select_network 10',
    ]);
    // the platform hears of the failure once the previous uplink is restored
    const restored = calls.map(c => c.endsWith(' -i wlan0 select_network 10')).lastIndexOf(true);
    expect(calls.indexOf('onSwitchWifiFinished wlan0 false')).to.be.above(restored);
  });

  it('should attach the monitor only after the old attempt is stopped', async () => {
    hooks.list = '0\tOld\tany\t[CURRENT]\n1\tlab\tany\t\n';
    hooks.onCommand = (cmd) => {
      if (cmd.endsWith('select_network 1'))
        emitLater(EVENT(1, 'WRONG_KEY'));
    };
    const result = await ncm.switchWifi('wlan0', 'lab', { key_mgmt: 'NONE' });
    expect(result).to.eql(['WRONG_KEY']);
    // a failure the old attempt raised before the disable never reaches a monitor attached after it
    const disableAt = calls.findIndex(c => c.endsWith('disable_network 1'));
    expect(disableAt).to.be.at.least(0);
    expect(calls.indexOf('spawn monitor')).to.be.above(disableAt);
  });

  it('should ignore events for other networks', async () => {
    hooks.onCommand = (cmd) => {
      if (cmd.endsWith('select_network 1')) {
        emitLater(EVENT(0, 'WRONG_KEY'));
        setTimeout(() => monitor.opts.onLine(EVENT(1, 'AUTH_FAILED')), 60);
      }
    };
    const result = await ncm.switchWifi('wlan0', 'lab', { key_mgmt: 'NONE' });
    expect(result).to.eql(['AUTH_FAILED']);
    expect(calls.filter(c => c.endsWith('reconfigure'))).to.have.length(1, 'restore runs once');
  });

  it('should restore once and release the lock once when the event races select_network', async () => {
    hooks.onCommand = (cmd) => {
      if (cmd.endsWith('select_network 1')) {
        monitor.opts.onLine(EVENT(1, 'WRONG_KEY'));
        monitor.opts.onLine(EVENT(1, 'WRONG_KEY'));
      }
    };
    const result = await ncm.switchWifi('wlan0', 'lab', { key_mgmt: 'NONE' });
    expect(result).to.eql(['WRONG_KEY']);
    await new Promise(resolve => setTimeout(resolve, 3500));
    expect(calls.filter(c => c.endsWith('reconfigure'))).to.have.length(1, 'restore runs once');
    // the poll, not the wait of the restore for the previous network
    expect(calls.filter(c => c.includes(' status | '))).to.have.length(1, 'no polling after the early exit');
    expect(ncm.isSwitchingWifi()).to.equal(false);
  });

  it('should fall back to polling when the monitor does not attach', async () => {
    hooks.pong = false;
    hooks.completed = false;
    hooks.onCommand = (cmd) => {
      if (cmd.endsWith('select_network 1'))
        hooks.completed = true;
    };
    const result = await ncm.switchWifi('wlan0', 'lab', { key_mgmt: 'NONE' });
    expect(result).to.eql([]);
    expect(monitor.quits).to.equal(1);
    expect(calls.some(c => c.endsWith('enable_network 0'))).to.equal(true, 'other networks re-enabled on success');
  });

  it('should keep polling after a transient CONN_FAILED and succeed', async () => {
    hooks.onCommand = (cmd) => {
      if (cmd.endsWith('select_network 1')) {
        emitLater(EVENT(1, 'CONN_FAILED'));
        // wpa_supplicant's own retry gets through
        setTimeout(() => { hooks.completed = true; }, 100);
      }
    };
    const result = await ncm.switchWifi('wlan0', 'lab', { key_mgmt: 'NONE' });
    expect(result).to.eql([]);
    expect(calls.some(c => c.endsWith('reconfigure'))).to.equal(false, 'no restore on success');
    expect(monitor.quits).to.equal(1);
    expect(ncm.isSwitchingWifi()).to.equal(false);
  });

  it('should return the generic error at the timeout after a non-credential reason', async () => {
    const realNow = Date.now;
    let offset = 0;
    Date.now = () => realNow() + offset;
    hooks.onCommand = (cmd) => {
      if (cmd.endsWith('select_network 1'))
        emitLater(EVENT(1, 'CONN_FAILED'));
      // jump past the 30s budget after the first failed poll
      if (cmd.endsWith('bssid_ignore clear'))
        offset = 31000;
    };
    try {
      const start = realNow();
      const result = await ncm.switchWifi('wlan0', 'lab', { key_mgmt: 'NONE' });
      expect(result).to.eql(['Failed to switch to lab']);
      expect(realNow() - start).to.be.above(2900, 'CONN_FAILED must not end the switch early');
    } finally {
      Date.now = realNow;
    }
    expect(calls.filter(c => c.endsWith('reconfigure'))).to.have.length(1, 'restore runs once');
    expect(monitor.quits).to.equal(1);
    expect(ncm.isSwitchingWifi()).to.equal(false);
  });

  it('should still fail early on WRONG_KEY after a CONN_FAILED', async () => {
    hooks.onCommand = (cmd) => {
      if (cmd.endsWith('select_network 1')) {
        emitLater(EVENT(1, 'CONN_FAILED'));
        setTimeout(() => monitor.opts.onLine(EVENT(1, 'WRONG_KEY')), 60);
      }
    };
    const start = Date.now();
    const result = await ncm.switchWifi('wlan0', 'lab', { key_mgmt: 'NONE' });
    expect(result).to.eql(['WRONG_KEY']);
    expect(Date.now() - start).to.be.below(2000);
  });

  it('should quit the monitor when it does not answer the ping', async () => {
    hooks.pong = false;
    let quitsBeforeSelect = null;
    hooks.onCommand = (cmd) => {
      if (cmd.endsWith('select_network 1')) {
        quitsBeforeSelect = monitor.quits;
        hooks.completed = true;
      }
    };
    await ncm.switchWifi('wlan0', 'lab', { key_mgmt: 'NONE' });
    expect(quitsBeforeSelect).to.equal(1, 'quit right after the ping wait');
    expect(monitor.quits).to.equal(1, 'not quit again at finish');
  });

  const wpaOf = () => calls.filter(c => c.startsWith('sudo /sbin/wpa_cli') && !c.endsWith(' status') && !c.includes(' get_network ')).map(c => c.split(' -i wlan0 ')[1]);

  it('should re-enable an enabled target when set_network fails', async () => {
    hooks.list = '0\tOld\tany\t[CURRENT]\n1\tlab\tany\t\n';
    hooks.failSet = true;
    const result = await ncm.switchWifi('wlan0', 'lab', { key_mgmt: 'NONE' });
    expect(result).to.eql(['FAIL']);
    expect(wpaOf()).to.eql(['disable_network 1', 'set_network 1 key_mgmt NONE', 'enable_network 1']);
    expect(ncm.isSwitchingWifi()).to.equal(false);
  });

  it('should keep the set_network value out of the error when wpa_cli exits non-zero', async () => {
    hooks.list = '0\tOld\tany\t[CURRENT]\n1\tlab\tany\t\n';
    hooks.exitSet = 'password';
    const result = await ncm.switchWifi('wlan0', 'lab', { key_mgmt: 'WPA-EAP', identity: 'alice', password: 'S3cret-eap' });
    expect(result).to.eql(['Failed to set password on wlan0, wpa_cli exited with 255']);
    expect(calls.some(c => c.includes(' set_network 1 password '))).to.equal(true);
    expect(wpaOf()).to.include('enable_network 1');
  });

  it('should re-enable a TEMP-DISABLED target when set_network fails', async () => {
    hooks.list = '0\tOld\tany\t[CURRENT]\n1\tlab\tany\t[TEMP-DISABLED]\n';
    hooks.failSet = true;
    const result = await ncm.switchWifi('wlan0', 'lab', { key_mgmt: 'NONE' });
    expect(result).to.eql(['FAIL']);
    expect(wpaOf()).to.eql(['disable_network 1', 'set_network 1 key_mgmt NONE', 'enable_network 1']);
    expect(ncm.isSwitchingWifi()).to.equal(false);
  });

  it('should re-enable an enabled target when a value throws after the disable', async () => {
    hooks.list = '0\tOld\tany\t[CURRENT]\n1\tlab\tany\t\n';
    const result = await ncm.switchWifi('wlan0', 'lab', { psk: 'short' });
    expect(String(result[0])).to.match(/TypeError/);
    expect(wpaOf()).to.eql(['disable_network 1', 'enable_network 1']);
  });

  it('should leave a [DISABLED] target disabled when set_network fails', async () => {
    hooks.list = '0\tOld\tany\t[CURRENT]\n1\tlab\tany\t[DISABLED]\n';
    hooks.failSet = true;
    await ncm.switchWifi('wlan0', 'lab', { key_mgmt: 'NONE' });
    expect(wpaOf().filter(c => c.startsWith('enable_network'))).to.eql([]);
  });

  it('should not enable a newly added network when set_network fails', async () => {
    hooks.failSet = true;
    await ncm.switchWifi('wlan0', 'lab', { key_mgmt: 'NONE' });
    expect(wpaOf().filter(c => c.startsWith('enable_network'))).to.eql([]);
  });

  it('should reject an unknown key before disabling the target', async () => {
    hooks.list = '0\tOld\tany\t[CURRENT]\n1\tlab\tany\t\n';
    const result = await ncm.switchWifi('wlan0', 'lab', { bogus: 'x' });
    expect(result).to.eql(['Invalid wpa_supplicant parameter: bogus']);
    expect(wpaOf()).to.eql([]);
    expect(monitor).to.equal(null, 'no wpa_cli monitor is spawned for a rejected request');
  });

  it('should accept the WPA3 keys and set them on the network', async () => {
    hooks.list = '0\tOld\tany\t[CURRENT]\n1\tlab\tany\t\n';
    hooks.failSelect = true;
    const result = await ncm.switchWifi('wlan0', 'lab', { key_mgmt: 'SAE', ieee80211w: 2, sae_password: 'pw' });
    expect(result).to.not.eql(['Invalid wpa_supplicant parameter: ieee80211w']);
    expect(wpaOf()).to.include.members(['set_network 1 key_mgmt SAE', 'set_network 1 ieee80211w 2', 'set_network 1 sae_password 7077']);
  });

  it('should prepare selecting only after the network is set up, with the pinned BSSID', async () => {
    hooks.list = '0\tOld\tany\t[CURRENT]\n1\tlab\t20:6d:31:ef:b3:70\t\n';
    hooks.completed = true;
    hooks.onCommand = (cmd) => { if (cmd.endsWith('select_network 1')) hooks.list = '0\tOld\tany\t\n1\tlab\t20:6d:31:ef:b3:70\t[CURRENT]\n'; };
    await ncm.switchWifi('wlan0', 'lab', {});
    const order = calls.filter(c => c.startsWith('prepareSelectWifi') || c.includes(' set_network ') || c.includes(' select_network '));
    expect(order[0]).to.include('set_network 1 ssid');
    expect(order[1]).to.equal('prepareSelectWifi lab 20:6d:31:ef:b3:70');
    expect(order[2]).to.include('select_network 1');
    expect(calls.filter(c => c.startsWith('onSwitchWifiFinished'))).to.eql(['onSwitchWifiFinished wlan0 true']);
  });

  it('should not prepare selecting for a rejected request', async () => {
    const result = await ncm.switchWifi('wlan0', 'lab', { bogus: '1' });
    expect(result[0]).to.include('bogus');
    expect(calls.filter(c => c.startsWith('prepareSelectWifi'))).to.eql([]);
    // nothing was moved for it, the AP may serve another attempt
    expect(calls.filter(c => c.startsWith('onSwitchWifiFinished'))).to.eql([]);
  });

  it('should restore the previous uplink when select_network fails after preparing disconnected it', async () => {
    hooks.disconnected = true;
    hooks.failSelect = true;
    await ncm.switchWifi('wlan0', 'lab', { key_mgmt: 'NONE' });
    const wpa = calls.filter(c => c.startsWith('sudo /sbin/wpa_cli') && !c.endsWith(' status')).map(c => c.split(' -i wlan0 ')[1]);
    expect(wpa.slice(-3)).to.eql(['reconfigure', 'select_network 10', 'reconnect']);
  });

  it('should not prepare or select when set_network replies FAIL', async () => {
    hooks.replyFail = ['set_network'];
    const result = await ncm.switchWifi('wlan0', 'lab', { key_mgmt: 'NONE' });
    expect(result).to.eql(['FAIL']);
    expect(calls.filter(c => c.startsWith('prepareSelectWifi'))).to.eql([]);
    expect(wpaOf().filter(c => c.startsWith('select_network'))).to.eql([]);
  });

  it('should restore the previous uplink when select_network replies FAIL after preparing disconnected it', async () => {
    hooks.disconnected = true;
    hooks.replyFail = ['select_network'];
    const result = await ncm.switchWifi('wlan0', 'lab', { key_mgmt: 'NONE' });
    expect(result).to.eql(['FAIL']);
    expect(wpaOf().slice(-3)).to.eql(['reconfigure', 'select_network 10', 'reconnect']);
  });

  describe('restoring the previous uplink after reconfigure gave every network a new id', () => {
    // the switch to lab is rejected for its key, also hands each command to onCommand
    const failSwitch = (onCommand) => {
      hooks.onCommand = (cmd) => {
        if (cmd.endsWith('select_network 1'))
          emitLater(EVENT(1, 'WRONG_KEY'));
        if (onCommand)
          onCommand(cmd);
      };
      return ncm.switchWifi('wlan0', 'lab', { key_mgmt: 'NONE' });
    };
    const afterReconfigure = () => wpaOf().slice(wpaOf().indexOf('reconfigure') + 1);

    it('should select the previous network by its new id and enable the others only once it is joined', async () => {
      hooks.list = '0\tOld\tany\t[CURRENT]\n2\tOther\tany\t\n';
      const result = await failSwitch((cmd) => { if (cmd.endsWith('select_network 10')) hooks.completed = true; });
      expect(result).to.eql(['WRONG_KEY']);
      // the old ids 0 and 2 are gone
      expect(afterReconfigure()).to.eql(['select_network 10', 'enable_network 12']);
    });

    it('should prepare the platform for the previous network by its new id before selecting it', async () => {
      hooks.list = '0\tOld\tany\t[CURRENT]\n2\tOther\tany\t\n';
      hooks.reloaded = '10\tOld\t3a:6d:31:64:18:93\t\n12\tOther\tany\t\n';
      await failSwitch((cmd) => { if (cmd.endsWith('select_network 10')) hooks.completed = true; });
      expect(hooks.prepared.slice(-1)).to.eql(['Old 3a:6d:31:64:18:93 10']);
      const preparedAt = calls.lastIndexOf('prepareSelectWifi Old 3a:6d:31:64:18:93');
      expect(preparedAt).to.be.above(calls.findIndex(c => c.endsWith(' reconfigure')));
      expect(preparedAt).to.be.below(calls.findIndex(c => c.endsWith(' select_network 10')));
    });

    it('should pass no bssid for a previous network not held to one', async () => {
      hooks.list = '0\tOld\tany\t[CURRENT]\n2\tOther\tany\t\n';
      await failSwitch((cmd) => { if (cmd.endsWith('select_network 10')) hooks.completed = true; });
      expect(hooks.prepared.slice(-1)).to.eql(['Old null 10']);
    });

    it('should still select the previous network when preparing the platform fails', async () => {
      hooks.list = '0\tOld\tany\t[CURRENT]\n2\tOther\tany\t\n';
      await failSwitch((cmd) => {
        if (cmd.endsWith(' reconfigure'))
          hooks.failPrepare = true;
        if (cmd.endsWith('select_network 10'))
          hooks.completed = true;
      });
      expect(afterReconfigure()).to.eql(['select_network 10', 'enable_network 12']);
    });

    // connected to Old at the start, at hooks.bssid
    const failSwitchFromJoined = (onCommand) => {
      hooks.bssid = '3a:6d:31:64:18:93';
      hooks.completed = true;
      return failSwitch((cmd) => {
        if (cmd.endsWith('disable_network 1'))
          hooks.completed = false;
        if (onCommand)
          onCommand(cmd);
      });
    };

    it('should disconnect before reconfigure so that no network is joined by signal before the previous one is selected', async () => {
      hooks.list = '0\tOld\tany\t[CURRENT]\n2\tOther\tany\t\n';
      await failSwitch((cmd) => { if (cmd.endsWith('select_network 10')) hooks.completed = true; });
      const wpa = wpaOf();
      expect(wpa[wpa.indexOf('reconfigure') - 1]).to.equal('disconnect');
      expect(wpa).to.not.include('reconnect');
    });

    it('should have the platform release a hold of the switch before it disconnects for the restore, even when that fails', async () => {
      for (const failRelease of [false, true]) {
        calls.length = 0;
        hooks.failRelease = failRelease;
        hooks.list = '0\tOld\tany\t[CURRENT]\n2\tOther\tany\t\n';
        hooks.completed = false;
        await failSwitch((cmd) => { if (cmd.endsWith('select_network 10')) hooks.completed = true; });
        const releasedAt = calls.indexOf('releaseSwitchHold wlan0');
        expect(releasedAt).to.be.above(calls.findIndex(c => c.endsWith(' select_network 1')));
        expect(releasedAt).to.be.below(calls.findIndex(c => c.endsWith(' -i wlan0 disconnect')));
        expect(afterReconfigure()).to.eql(['select_network 10', 'enable_network 12']);
      }
    });

    it('should hold the previous network to the BSS it was on until it is joined again', async () => {
      hooks.list = '0\tOld\tany\t[CURRENT]\n2\tOther\tany\t\n';
      const result = await failSwitchFromJoined((cmd) => { if (cmd.endsWith('select_network 10')) hooks.completed = true; });
      expect(result).to.eql(['WRONG_KEY']);
      expect(afterReconfigure()).to.eql(['set_network 10 bssid 3a:6d:31:64:18:93', 'select_network 10', 'set_network 10 bssid any', 'enable_network 12']);
      expect(hooks.prepared.slice(-1)).to.eql(['Old 3a:6d:31:64:18:93 10']);
      expect(calls.lastIndexOf('prepareSelectWifi Old 3a:6d:31:64:18:93')).to.be.below(calls.findIndex(c => c.endsWith(' select_network 10')));
    });

    it('should give the platform the frequency of the BSS the previous network is held to', async () => {
      hooks.list = '0\tOld\tany\t[CURRENT]\n2\tOther\tany\t\n';
      hooks.freq = 5240;
      await failSwitchFromJoined((cmd) => { if (cmd.endsWith('select_network 10')) hooks.completed = true; });
      expect(hooks.prepared.slice(-1)).to.eql(['Old 3a:6d:31:64:18:93 10']);
      expect(hooks.preparedFreqs.slice(-1)).to.eql([5240]);
    });

    it('should give the platform no frequency for a BSS other than the one it was on', async () => {
      hooks.freq = 5240;
      for (const [reloaded, replyFail, prepared, freq] of [
        ['10\tOld\t20:6d:31:61:01:93\t\n12\tOther\tany\t\n', [], 'Old 20:6d:31:61:01:93 10', null],
        ['10\tOld\t3a:6d:31:64:18:93\t\n12\tOther\tany\t\n', [], 'Old 3a:6d:31:64:18:93 10', 5240],
        [null, ['set_network 10 bssid'], 'Old null 10', null],
      ]) {
        hooks.list = '0\tOld\tany\t[CURRENT]\n2\tOther\tany\t\n';
        hooks.reloaded = reloaded;
        hooks.replyFail = replyFail;
        await failSwitchFromJoined((cmd) => { if (cmd.endsWith('select_network 10')) hooks.completed = true; });
        expect(hooks.prepared.slice(-1)).to.eql([prepared]);
        expect(hooks.preparedFreqs.slice(-1)).to.eql([freq]);
      }
    });

    it('should release the hold before enabling the others when the previous network is not joined in time', async () => {
      hooks.list = '0\tOld\tany\t[CURRENT]\n2\tOther\tany\t\n';
      await failSwitchFromJoined();
      expect(afterReconfigure()).to.eql(['set_network 10 bssid 3a:6d:31:64:18:93', 'select_network 10', 'set_network 10 bssid any', 'enable_network 12']);
    });

    it('should release the hold when the previous network cannot be selected', async () => {
      hooks.list = '0\tOld\tany\t[CURRENT]\n2\tOther\tany\t\n';
      hooks.replyFail = ['select_network 10'];
      await failSwitchFromJoined();
      expect(afterReconfigure()).to.eql(['set_network 10 bssid 3a:6d:31:64:18:93', 'select_network 10', 'set_network 10 bssid any', 'reconnect']);
    });

    it('should leave the hold alone when a restart of wpa_supplicant gave its id to another network', async () => {
      hooks.list = '0\tOld\tany\t[CURRENT]\n2\tOther\tany\t\n';
      await failSwitchFromJoined((cmd) => {
        if (cmd.endsWith('select_network 10')) {
          hooks.list = '10\tOther\t20:6d:31:61:01:93\t\n';
          hooks.bssids = {};
          hooks.completed = true;
        }
      });
      expect(afterReconfigure().filter(c => c.startsWith('set_network'))).to.eql(['set_network 10 bssid 3a:6d:31:64:18:93']);
    });

    it('should release the hold of a non-ASCII previous ssid', async () => {
      hooks.list = '0\tCaf\\xc3\\xa9\tany\t[CURRENT]\n2\tOther\tany\t\n';
      await failSwitchFromJoined((cmd) => { if (cmd.endsWith('select_network 10')) hooks.completed = true; });
      expect(afterReconfigure()).to.include('set_network 10 bssid any');
    });

    it('should prepare and release the hold of a previous ssid with a newline', async () => {
      hooks.list = '0\tA\\nB\tany\t[CURRENT]\n2\tOther\tany\t\n';
      await failSwitchFromJoined((cmd) => { if (cmd.endsWith('select_network 10')) hooks.completed = true; });
      expect(hooks.prepared.slice(-1)).to.eql(['A\nB 3a:6d:31:64:18:93 10']);
      expect(afterReconfigure()).to.include('set_network 10 bssid any');
    });

    it('should not hold a previous network the config holds to a BSS of its own', async () => {
      hooks.list = '0\tOld\tany\t[CURRENT]\n2\tOther\tany\t\n';
      hooks.reloaded = '10\tOld\t20:6d:31:61:01:93\t\n12\tOther\tany\t\n';
      await failSwitchFromJoined((cmd) => { if (cmd.endsWith('select_network 10')) hooks.completed = true; });
      expect(afterReconfigure()).to.eql(['select_network 10', 'enable_network 12']);
      expect(hooks.prepared.slice(-1)).to.eql(['Old 20:6d:31:61:01:93 10']);
    });

    it('should still select the previous network when holding it fails', async () => {
      hooks.list = '0\tOld\tany\t[CURRENT]\n2\tOther\tany\t\n';
      hooks.replyFail = ['set_network 10 bssid'];
      await failSwitchFromJoined((cmd) => { if (cmd.endsWith('select_network 10')) hooks.completed = true; });
      expect(afterReconfigure()).to.eql(['set_network 10 bssid 3a:6d:31:64:18:93', 'select_network 10', 'enable_network 12']);
      expect(hooks.prepared.slice(-1)).to.eql(['Old null 10']);
    });

    it('should prepare the platform for a non-ASCII previous ssid by its decoded name', async () => {
      hooks.list = '0\tCaf\\xc3\\xa9\tany\t[CURRENT]\n2\tOther\tany\t\n';
      await failSwitch((cmd) => { if (cmd.endsWith('select_network 10')) hooks.completed = true; });
      expect(hooks.prepared.slice(-1)).to.eql(['Caf\u00e9 null 10']);
      expect(afterReconfigure()).to.eql(['select_network 10', 'enable_network 12']);
    });

    it('should wait for the previous network to be joined before enabling the others', async () => {
      hooks.list = '0\tOld\tany\t[CURRENT]\n2\tOther\tany\t\n';
      let polls = 0;
      await failSwitch((cmd) => {
        if (cmd.endsWith(' -i wlan0 status') && hooks.selected === '10' && ++polls === 3)
          hooks.completed = true;
      });
      const statusAt = calls.map((c, i) => c.endsWith(' -i wlan0 status') ? i : -1).filter(i => i >= 0);
      const enableAt = calls.findIndex(c => c.endsWith(' enable_network 12'));
      expect(statusAt).to.have.lengthOf(3);
      expect(enableAt).to.be.above(statusAt[2]);
    });

    it('should enable the others anyway when the previous network is not joined in time', async () => {
      hooks.list = '0\tOld\tany\t[CURRENT]\n2\tOther\tany\t\n';
      await failSwitch();
      expect(calls.filter(c => c.endsWith(' -i wlan0 status'))).to.have.lengthOf(15);
      expect(afterReconfigure()).to.eql(['select_network 10', 'enable_network 12']);
    });

    it('should pick the previous one of two networks with its ssid by its position', async () => {
      hooks.list = '0\tOld\tany\t\n2\tOld\tany\t[CURRENT]\n';
      await failSwitch();
      expect(afterReconfigure()[0]).to.equal('select_network 12');
    });

    it('should leave wpa_supplicant on the file when the previous network is not in it, e.g. one a switch added', async () => {
      hooks.list = '0\tOther\tany\t\n2\tGone\tany\t[CURRENT]\n';
      hooks.reloaded = '10\tOther\tany\t\n';
      await failSwitch();
      expect(afterReconfigure()).to.eql(['reconnect']);
    });

    it('should leave wpa_supplicant on the file when no network was current', async () => {
      hooks.list = '0\tOther\tany\t\n';
      await failSwitch();
      expect(afterReconfigure()).to.eql(['reconnect']);
    });

    it('should not enable the others when the previous network cannot be selected', async () => {
      hooks.list = '0\tOld\tany\t[CURRENT]\n2\tOther\tany\t\n';
      hooks.replyFail = ['select_network 10'];
      await failSwitch();
      expect(afterReconfigure()).to.eql(['select_network 10', 'reconnect']);
    });
  });
});
