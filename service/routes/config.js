/*    Copyright 2019-2021 Firewalla Inc.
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

'use strict';

const express = require('express');
const router = express.Router();
const bodyParser = require('body-parser');
const log = require('../../util/logger.js')(__filename);
const ncm = require('../../core/network_config_mgr.js');
const ns = require('../../core/network_setup.js');
const util = require('../../util/util.js');
const AsyncLock = require('async-lock');
const lock = new AsyncLock();
const sensorLoader = require('../../sensors/sensor_loader.js');
const constants = require('../../util/constants.js');

const WLAN_FLAG_WEP         = 0b1
const WLAN_FLAG_WPA         = 0b10
const WLAN_FLAG_WPA2        = 0b100
const WLAN_FLAG_PSK         = 0b1000
const WLAN_FLAG_EAP         = 0b10000
const WLAN_FLAG_SAE         = 0b100000
const WLAN_FLAG_PSK_SHA256  = 0b1000000
const WLAN_FLAG_EAP_SHA256  = 0b10000000

const LOCK_NETWORK_CONFIG_NCID = "LOCK_NETWORK_CONFIG_NCID";

const _ = require('lodash');
const { exec } = require('child-process-promise');
const txn = require('../../core/config_transaction.js');
const serviceStatus = require('../../core/service_status.js');

const T_OP_APPEND = "append";
const T_OP_COMMIT = "commit";
const T_OP_REVERT = "revert";
const validTransactionOps = [T_OP_APPEND, T_OP_COMMIT, T_OP_REVERT];
const T_REVERT_TIMEOUT_MAX_SEC = 1200; // non-transaction changes are rejected while a transaction is open


router.get('/active', async (req, res, next) => {
  const config = await txn.getEffectiveConfig();
  if(config) {
    res.json(config);
  } else {
    res.status(404).send('');
  }
});

router.get('/wans', async (req, res, next) => {
  await ncm.getWANs().then((wans) => {
    res.status(200).json(wans);
  }).catch((err) => {
    log.error(req.url, err)
    res.status(500).json({errors: [err.message]});
  });
});

router.get('/lans', async (req, res, next) => {
  await ncm.getLANs().then((lans) => {
    res.status(200).json(lans);
  }).catch((err) => {
    log.error(req.url, err)
    res.status(500).json({errors: [err.message]});
  });
});

router.get('/wlan/:intf/available', async (req, res, _next) => {
  try {
    const detailed = await ncm.getWlansViaWpaSupplicant(Number(req.query.waitForScan))
    log.debug(`Got ${detailed.length} SSIDs from wpa_supplicant`)
    const result = detailed
      .filter(w => w.ssid != '')
      .sort( (a, b) => b.signal - a.signal )
      // combine same ssid
      .reduce( (prev, curr) => {
        const wlan = prev.find(e => e.ssid == curr.ssid)
        if (wlan) wlan.flags = _.union(wlan.flags, curr.flags)
        else prev.push(_.pick(curr, 'ssid', 'signal', 'flags'))
        return prev
      }, [])
      // map result to a compact array
      .map(w => {
        const result = [ w.ssid, w.signal ]
        const flags = w.flags.map(f => {
          let bitFlag = 0
          const split = f.split(/[+-]/)
          switch (split[0]) {
            case 'WEP':
              bitFlag |= WLAN_FLAG_WEP
              break
            case 'EAP': // EAP without WPA
              bitFlag |= WLAN_FLAG_EAP
              break
            case 'WPA':
              bitFlag |= WLAN_FLAG_WPA
              break
            case 'RSN':
            case 'WPA2':
              bitFlag |= WLAN_FLAG_WPA2
              break
          }

          let i = 1
          while (i < split.length) {
            switch (split[i++]) {
              case 'PSK':
                if (split[i] == 'SHA256') {
                  bitFlag |= WLAN_FLAG_PSK_SHA256
                  i ++
                } else
                  bitFlag |= WLAN_FLAG_PSK
                break
              case 'EAP':
                if (split[i] == 'SHA256') {
                  bitFlag |= WLAN_FLAG_EAP_SHA256
                  i ++
                } else
                  bitFlag |= WLAN_FLAG_EAP
                break
              case 'SAE':
                bitFlag |= WLAN_FLAG_SAE
                break
            }
          }

          return bitFlag
        }).filter(Boolean)

        if (flags.length) result.push(flags)

        return result
      })
    res.status(200).json(result)
  } catch(err) {
    log.error(req.url, err)
    res.status(500).json({errors: [err.message]});
  }
});

router.get('/wlan/:intf/channels', async (req, res, _next) => {
  try {
    const channels = await ncm.getAvailableChannelsHostapd()
    res.status(200).json(channels)
  } catch(err) {
    log.error(req.url, err)
    res.status(500).json({errors: [err.message]});
  }
});

const jsonParser = bodyParser.json();

router.post('/wan/:intf/connectivity', jsonParser, async (req, res, next) => {
  await ncm.checkWanConnectivity(req.params.intf, req.body).then((result) => {
    res.status(200).json(result);
  }).catch((err) => {
    log.error(req.url, err)
    res.status(500).json({errors: [err.message]});
  });
});

router.get('/wan/connectivity', async (req, res, next) => {
  try {
    const options = {live: req.query.live === "true" || false};
    const status = await ncm.isAnyWanConnected(options);
    res.status(200).json(status);
  } catch(err) {
    res.status(500).json({errors: [err.message]});
  }
});

router.post('/wlan/switch_wifi/:intf',
  jsonParser,
  async (req, res, next) => {
    const intf = req.params.intf;
    const config = req.body;
    if (!config || !config.ssid) {
      res.status(400).json({errors: ['"ssid" is not specified.']});
      return;
    }
    const errors = await ncm.switchWifi(intf, config.ssid, config.params, config.testOnly).catch((err) => [err.message]);
    if (errors && errors.length != 0) {
      log.error(`Failed to switch to ssid ${config.ssid} on ${intf}`, errors);
      res.status(400).json({errors: errors});
    } else {
      log.info(`Successfully switched to ssid ${config.ssid} on ${intf}`, errors);
      res.status(200).json({errors: []});
    }
  });

router.get('/phy_interfaces', async (req, res, next) => {
  await ncm.getPhyInterfaceNames().then((intfs) => {
    res.status(200).json({intfs: intfs});
  }).catch((err) => {
    res.status(500).json({errors: [err.message]});
  });
});

router.get('/phy_interfaces/state/simple', async (req, res, next) => {
  try {
    const intfs = await ncm.getPhyInterfaceNames()
    const result = {}
    for (const intf of intfs) {
      result[intf] = await ncm.getInterfaceSimple(intf)
    }
    res.status(200).json(result);
  } catch(err) {
    log.error(req.url, err)
    res.status(500).json({errors: [err.message]});
  }
});

router.get('/interfaces/:intf', async (req, res, next) => {
  const intf = req.params.intf;
  await ncm.getInterface(intf).then((result) => {
    if (result) {
      res.status(200).json(result);
    } else {
      res.status(404).send('');
    }
  }).catch((err) => {
    log.error(req.url, err)
    res.status(500).json({errors: [err.message]});
  });
});

router.get('/interfaces', async (req, res, next) => {
  await ncm.getInterfaces().then((result) => {
    if (result) {
      res.status(200).json(result);
    } else {
      res.status(404).send('');
    }
  }).catch((err) => {
    log.error(req.url, err)
    res.status(500).json({errors: [err.message]});
  })
});

router.post('/set',
  jsonParser,
  async (req, res, next) => {
    // a write waits for the rollback of a transaction cut off by a reboot, which the boot's own apply_current_config finishes
    if (!await txn.waitForBootRecovery()) {
      const errMsg = "The rollback of a config change transaction cut off by a reboot is still in progress";
      log.error(errMsg);
      res.status(503).json({errors: [errMsg]});
      return;
    }
    await ncm.acquireConfigRWLock(async () => {
      let newConfig = req.body;
      const transactionOp = newConfig.transactionOp;
      const transID = newConfig.transID;
      delete newConfig.transactionOp; // do not leave transactionOp in the saved config
      delete newConfig.transID;
      const ignoreNcid = newConfig.ignoreNcid || false;
      delete newConfig.ignoreNcid;
      const transactionTimeout = newConfig.transactionTimeout;
      delete newConfig.transactionTimeout;
      if (transactionOp && !validTransactionOps.includes(transactionOp)) {
        const errMsg = `Unrecognized transactionOp in config: ${transactionOp}`;
        log.error(errMsg);
        res.status(400).json({errors:[errMsg]});
        return;
      }
      if (transactionTimeout !== undefined && !(typeof transactionTimeout === "number" && util.toBoundedInt(transactionTimeout, 1, T_REVERT_TIMEOUT_MAX_SEC) !== null)) {
        const errMsg = `Invalid transactionTimeout: ${JSON.stringify(transactionTimeout)}, must be an integer in [1, ${T_REVERT_TIMEOUT_MAX_SEC}] seconds`;
        log.error(errMsg);
        res.status(400).json({errors: [errMsg]});
        return;
      }
      if (txn.isOpen() && !validTransactionOps.includes(transactionOp)) {
        const errMsg = "A config change transaction context is in progress, reject non-transaction change request";
        log.error(errMsg);
        res.status(400).json({errors:[errMsg]});
        return;
      }
      if (!txn.isOpen() && (transactionOp === T_OP_COMMIT || transactionOp === T_OP_REVERT)) {
        const errMsg = "No ongoing config change transaction context, cannot commit or revert";
        log.error(errMsg);
        res.status(400).json({errors: [errMsg]});
        return;
      }
      if (validTransactionOps.includes(transactionOp) && _.isEmpty(transID)) {
        const errMsg = `transID is not defined in transactional network config change request`;
        log.error(errMsg);
        res.status(400).json({errors: [errMsg]});
        return;
      }
      if (txn.isOpen() && (_.isEmpty(transID) || transID !== txn.getTransID())) {
        const errMsg = `transID ${transID} does not match current transaction ID`;
        log.error(errMsg);
        res.status(400).json({errors: [errMsg]});
        return;
      }
      if (txn.isOpen()) {
        switch (transactionOp) {
          case T_OP_COMMIT:
            newConfig = await ncm.getActiveConfig(true);
            const commitErrors = await txn.commit(newConfig); // save transaction config to persisted config
            log.info("Commit config change transaction, ncid", newConfig.ncid);
            res.status(_.isEmpty(commitErrors) ? 200 : 500).json({errors: commitErrors, "ncid": newConfig.ncid || ""});
            return;
          case T_OP_REVERT: {
            log.info("Manually revert back to previous persisted config");
            const errors = await txn.revertNow();
            if (_.isEmpty(errors)) {
              const persisted = await ncm.getActiveConfig(false);
              res.status(200).json({errors: [], ncid: (persisted && persisted.ncid) || ""});
            } else {
              res.status(400).json({errors});
            }
            return;
          }
          default:
        }
      }
      let errors = await ncm.validateConfig(newConfig, { incoming: true });
      if (errors && errors.length != 0) {
        log.error("Invalid network config", errors);
        res.status(400).json({errors: errors});
        return;
      }
  
      try {
        errors = await ncm.validateNcidOrReqId(newConfig, txn.isOpen(), ignoreNcid);
        if (errors && errors.length !== 0) {
          log.error("Invalid network config", errors);
          res.status(400).json({ errors: errors });
        } else {
          const timeout = transactionTimeout !== undefined ? transactionTimeout * 1000 : undefined;
          newConfig.ncid = util.generateUUID();
          if (transactionOp === T_OP_APPEND)
            await txn.begin(transID, newConfig, timeout);
          // a failed append is rolled back by the transaction, which checks the result
          errors = await ncm.tryApplyConfig(newConfig, false, transactionOp !== T_OP_APPEND);
          if (errors && errors.length !== 0) {
            log.error("Failed to apply new network config", errors);
            if (transactionOp === T_OP_APPEND)
              await txn.applyFailed();
            res.status(400).json({ errors: errors });
          } else {
            log.info("New config is applied with no error");
            log.info("New ncid generated", newConfig.ncid);
            if (transactionOp === T_OP_APPEND) {
              // a candidate left running without its timer is rolled back at once
              const armError = await txn.arm(transID, newConfig, timeout).then(() => null, (err) => err);
              if (armError) {
                log.error("Failed to open config change transaction, rolling it back", armError.message);
                const rollbackErrors = await txn.applyFailed();
                const outcome = _.isEmpty(rollbackErrors) ? "is rolled back" : "failed to roll back";
                res.status(500).json({ errors: [`config change transaction could not be opened and ${outcome}: ${armError.message}`].concat(rollbackErrors) });
                return;
              }
            } else {
              await ncm.saveConfig(newConfig, false);
            }
            res.status(200).json({ errors: errors, ncid: newConfig.ncid });
          }
        }
      } catch (err) {
        log.error("Cannot set network config", err.message);
        res.status(500).json({ errors: [err.message] });
      }
    }).catch((err) => {
      log.error("Failed to set network config", err.message);
      res.status(500).json({errors: [err.message]});
    });
  });

// fireboot gives up on prepare_env after this many seconds and then skips apply_current_config
const BOOT_PREPARE_WAIT = 60;

router.post('/prepare_env',
  jsonParser,
  async (req, res, next) => {
    const t1 = Date.now() / 1000;
    const started = util.monotonicMs();
    const elapsed = () => (util.monotonicMs() - started) / 1000;
    let error = await ns.prepareEnvironment().then(() => null, (err) => err);
    // the rollback of a transaction cut off by a reboot runs in the apply after this, so a failure gets one more try if it fits
    // in fireboot's wait, and the transaction ends if the environment stays unprepared
    if (error && txn.isBootRevert() && 2 * elapsed() + 2 < BOOT_PREPARE_WAIT - 5) {
      log.error("Failed to prepare network environment, trying once more for the rollback of the transaction cut off by a reboot", error.message);
      await util.delay(2000);
      error = await ns.prepareEnvironment().then(() => null, (err) => err);
    }
    if (error && txn.isBootRevert())
      await txn.bootPrepareFailed([`network environment is not prepared: ${error.message}`]);
    if (error) {
      log.error(req.url, error);
      res.status(500).json({errors: [error.message]});
      return;
    }
    const t2 = Date.now() / 1000;
    log.info(`prepareEnvironment took ${t2 - t1} seconds`);
    res.status(200).json({errors: []});
    // fireboot stopped waiting and skips apply_current_config, so the rollback applies the persisted config itself
    if (txn.isBootRevert() && elapsed() > BOOT_PREPARE_WAIT) {
      log.warn(`Network environment took over ${BOOT_PREPARE_WAIT} seconds to prepare, applying the persisted config for the rollback the boot no longer waits for`);
      await txn.markPrepared();
      const result = await ncm.acquireConfigRWLock(applyCurrentConfig).catch((err) => ({status: 500, errors: [err.message]}));
      if (result.status !== 200)
        log.error("Failed to apply the persisted config after a late preparation", result.errors || result.text);
    }
  })

router.get('/transaction', async (req, res, next) => {
  await ncm.getTransactionRecord().then((record) => {
    if (record)
      res.json(_.omit(record, ["bootId"]));
    else
      res.status(404).send('');
  }).catch((err) => {
    log.error(req.url, err.message);
    res.status(500).json({errors: [err.message]});
  });
});

router.get('/services', async (req, res, next) => {
  await serviceStatus.getStatus().then((status) => {
    res.json(status);
  }).catch((err) => {
    log.error(req.url, err.message);
    res.status(500).json({errors: [err.message]});
  });
});

// under the config lock: applies the config that should run, {status, errors} or {status, text}
async function applyCurrentConfig() {
  // during a transaction its candidate is what runs: it is applied again and stays the transaction's, never saved as the
  // persisted config. A refusal would fail init_network_config, and a boot with it
  const inTransaction = txn.isOpen();
  // the first apply of the boot after a reboot cut off a transaction: its checked rollback decides what the boot hears
  const bootRevert = txn.isBootRevert();
  const currentConfig = await txn.getEffectiveConfig();
  if (!currentConfig)
    return {status: 404, text: "Network config is not set."};
  let errors = await ncm.validateConfig(currentConfig);
  if (errors && errors.length != 0) {
    log.error("Invalid network config", errors);
    await txn.bootApplied(currentConfig, errors, false);
    return {status: 400, errors};
  }
  // a candidate that fails is rolled back the checked way, the errors are then those of the rollback
  if (inTransaction)
    errors = await txn.reapplyEffectiveConfig(currentConfig);
  else
    errors = await txn.bootApplied(currentConfig, await ncm.tryApplyConfig(currentConfig, false, !bootRevert));
  if (errors && errors.length != 0) {
    log.error("Failed to apply current network config", errors);
    return {status: 400, errors};
  }
  log.info("Current config is applied with no error");
  if (!inTransaction)
    await ncm.saveConfig(currentConfig);
  return {status: 200, errors: errors || []};
}

router.post('/apply_current_config',
  jsonParser,
  async (req, res, next) => {
    await ncm.acquireConfigRWLock(async () => {
      const result = await applyCurrentConfig();
      if (result.text !== undefined)
        res.status(result.status).send(result.text);
      else
        res.status(result.status).json({errors: result.errors});
    }).catch((err) => {
      log.error("Failed to apply current config", err.message);
      res.status(500).json({errors: [err.message]});
    });
  });

router.post('/renew_dhcp_lease',
  jsonParser,
  async (req, res, next) => {
    const intf = req.body.intf;
    if (!intf) {
      res.status(400).json({errors: ['"intf" is not specified']});
      return;
    }
    const prev = await ncm.getDHCPLease(intf).catch((err) => null);
    if (prev && prev.ts && Date.now() / 1000 - prev.ts < 60) {
      // directly return previous lease info if renew interval is less than 60 seconds
      res.status(200).json({errors: [], info: prev});
      return;
    }
    await ncm.renewDHCPLease(intf).then((info) => {
      if (info)
        res.status(200).json({errors: [], info});
      else
        res.status(500).json({errors: [`Failed to renew DHCP lease on ${intf}`]});
    }).catch((err) => {
      res.status(400).json({errors: [err.message]});
    });
  });

router.post('/renew_dhcp6_lease',
  jsonParser,
  async (req, res, next) => {
    const intf = req.body.intf;
    if (!intf) {
      res.status(400).json({errors: ['"intf" is not specified']});
      return;
    }
    const prev = await ncm.getDHCP6Lease(intf).catch((err) => null);
    if (prev && prev.ts && Date.now() / 1000 - prev.ts < 60) {
      // directly return previous lease info if renew interval is less than 60 seconds
      res.status(200).json({errors: [], info: prev});
      return;
    }
    await ncm.renewDHCP6Lease(intf).then((info) => {
      if (info)
        res.status(200).json({errors: [], info});
      else
        res.status(500).json({errors: [`Failed to renew DHCPv6 lease on ${intf}`]});
    }).catch((err) => {
      res.status(400).json({errors: [err.message]});
    });
  });

router.post('/power_mode',
  jsonParser,
  async (req, res, next) => {
    const powerMode = req.body.powerMode;
    if (!powerMode) {
      res.status(400).json({errors: ['"powerMode" is not specified']});
      return;
    }
    if (!constants.SUPPORTED_POWER_MODES.includes(powerMode)) {
      res.status(400).json({errors: ['Invalid power mode']});
      return;
    }
    const pdoSensor = sensorLoader.getSensor('PDOSensor');
    if (pdoSensor) {
      await pdoSensor.setPowerMode(powerMode);
      const configuredPowerMode = await pdoSensor.getPowerMode();
      const effectivePowerMode = await pdoSensor.getEffectivePowerMode();
      const pdoInfo = await pdoSensor.getPDOInfo();
      res.status(200).json({configuredPowerMode, effectivePowerMode, pdoInfo});
    } else {
      res.status(500).json({errors: ['PDO sensor not found']});
    }
  });

router.get('/power_mode',
  async (req, res, next) => {
    const pdoSensor = sensorLoader.getSensor('PDOSensor');
    if (pdoSensor) {
      const configuredPowerMode = await pdoSensor.getPowerMode();
      const effectivePowerMode = await pdoSensor.getEffectivePowerMode();
      const pdoInfo = await pdoSensor.getPDOInfo();
      res.status(200).json({configuredPowerMode, effectivePowerMode, pdoInfo});
    } else {
      res.status(500).json({errors: ['PDO sensor not found']});
    }
  });

// the addresses sshd listens on, and the ones left out because sshd cannot listen on more
router.get('/sshd/listen_state', async (req, res, next) => {
  const SSHDPlugin = require('../../plugins/sshd/sshd_plugin.js');
  await SSHDPlugin.getListenState().then((state) => {
    res.status(200).json(state);
  }).catch((err) => {
    res.status(500).json({errors: [err.message]});
  });
});

router.get('/dhcp_lease/:intf', async (req, res, next) => {
    const intf = req.params.intf;
    if (!intf) {
      res.status(400).json({errors: ['"intf" is not specified']});
      return;
    }
    await ncm.getDHCPLease(intf).then((info) => {
      if (info)
        res.status(200).json({errors: [], info});
      else
        res.status(500).json({errors: [`Failed to get DHCP lease on ${intf}`]});
    }).catch((err) => {
      res.status(400).json({errors: [err.message]});
    });
  })

router.get('/dhcp6_lease/:intf', async (req, res, next) => {
    const intf = req.params.intf;
    if (!intf) {
      res.status(400).json({errors: ['"intf" is not specified']});
      return;
    }
    await ncm.getDHCP6Lease(intf).then((info) => {
      if (info)
        res.status(200).json({errors: [], info});
      else
        res.status(500).json({errors: [`Failed to get DHCPv6 lease on ${intf}`]});
    }).catch((err) => {
      res.status(400).json({errors: [err.message]});
    });
  })
  
module.exports = router;
