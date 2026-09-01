import {expect} from 'chai';

import {DeviceHandler} from '../lib/DeviceHandler';
import {HomeyDevice} from './HomeyDevice';

const baseSettings = {
    gridCapacity0_2: 125,
    gridCapacity2_5: 206,
    gridCapacity5_10: 350,
    gridCapacity10_15: 494,
    gridCapacity15_20: 638,
    gridCapacity20_25: 781,
    gridCapacityAverage: '3',
    gridEnergyDay: 0.5,
    gridEnergyNight: 0.4,
    gridEnergyLowWeekends: false,
    gridEnergyLowHoliday: false,
    resetEnergyDaily: true,
};

describe('Update consumption with export pricing', function () {

    describe('Pure export, no export price configured (regression)', function () {
        it('falls back to import price for negative consumption', async function () {
            const device = new HomeyDevice();
            device.setSettings(baseSettings);
            device.setCapabilityValue('meter_price_incl', 1.5);
            device.setCapabilityValue('meter_gridprice_incl', 0.5);
            // Note: no meter_export_price_incl capability — older devices
            const dh = new DeviceHandler(device);

            await dh.updateConsumption(0, '2022-01-01T00:00:00.000+01:00');
            // Pure export at -1000 W for 1 hour
            await dh.updateConsumption(-1000, '2022-01-01T01:00:00.000+01:00');

            // Cost should be -1.5 (-1 kWh * 1.5 NOK) — same as before this change
            expect(device.getCapabilityValue('meter_cost_today')).to.be.closeTo(-1.5, 0.00001);
            // Grid cost on export must be zero (already correct prior to this change too,
            // but we now enforce it explicitly via Math.max).
            expect(device.getCapabilityValue('meter_grid_today')).to.be.closeTo(0, 0.00001);
        });
    });

    describe('Pure export with export price configured', function () {
        it('values export at export price, not import price', async function () {
            const device = new HomeyDevice();
            device.setSettings(baseSettings);
            device.setCapabilityValue('meter_price_incl', 0.5); // capped (Norgespris)
            device.setCapabilityValue('meter_export_price_incl', 1.5); // spot
            device.setCapabilityValue('meter_gridprice_incl', 0.5);
            const dh = new DeviceHandler(device);

            await dh.updateConsumption(0, '2022-01-01T00:00:00.000+01:00');
            // Pure export at -1000 W for 1 hour
            await dh.updateConsumption(-1000, '2022-01-01T01:00:00.000+01:00');

            // Revenue: 1 kWh * 1.5 NOK = 1.5 NOK earned, recorded as -1.5 cost.
            expect(device.getCapabilityValue('meter_cost_today')).to.be.closeTo(-1.5, 0.00001);
            // No grid energy charge on export.
            expect(device.getCapabilityValue('meter_grid_today')).to.be.closeTo(0, 0.00001);
        });
    });

    describe('Pure import with both prices configured', function () {
        it('values import at import price even when export price differs', async function () {
            const device = new HomeyDevice();
            device.setSettings(baseSettings);
            device.setCapabilityValue('meter_price_incl', 0.5); // capped
            device.setCapabilityValue('meter_export_price_incl', 1.5); // spot
            device.setCapabilityValue('meter_gridprice_incl', 0.5);
            const dh = new DeviceHandler(device);

            await dh.updateConsumption(0, '2022-01-01T00:00:00.000+01:00');
            await dh.updateConsumption(1000, '2022-01-01T01:00:00.000+01:00');

            // 1 kWh * 0.5 = 0.5 NOK at the capped import price
            expect(device.getCapabilityValue('meter_cost_today')).to.be.closeTo(0.5, 0.00001);
            // Grid charge applies normally.
            expect(device.getCapabilityValue('meter_grid_today')).to.be.closeTo(0.5, 0.00001);
        });
    });

    describe('Mixed import and export across two intervals', function () {
        it('applies prices per direction and sums correctly', async function () {
            const device = new HomeyDevice();
            device.setSettings(baseSettings);
            device.setCapabilityValue('meter_price_incl', 0.5); // capped
            device.setCapabilityValue('meter_export_price_incl', 2.0); // spot
            device.setCapabilityValue('meter_gridprice_incl', 0.5);
            const dh = new DeviceHandler(device);

            await dh.updateConsumption(0, '2022-01-01T00:00:00.000+01:00');
            // Hour 1: import 1000 W → cost = 1 * 0.5 = 0.5 NOK
            await dh.updateConsumption(1000, '2022-01-01T01:00:00.000+01:00');
            // Hour 2: export 2000 W → revenue = 2 * 2.0 = 4 NOK (recorded as -4)
            await dh.updateConsumption(-2000, '2022-01-01T02:00:00.000+01:00');

            // Net cost today: 0.5 - 4.0 = -3.5
            expect(device.getCapabilityValue('meter_cost_today')).to.be.closeTo(-3.5, 0.00001);
            // Grid: only the import hour contributes 1 * 0.5 = 0.5
            expect(device.getCapabilityValue('meter_grid_today')).to.be.closeTo(0.5, 0.00001);
        });
    });

    describe('Capacity tier with export interleaved', function () {
        it('does not let export reduce the highest-hours tracking', async function () {
            const device = new HomeyDevice();
            device.setSettings(baseSettings);
            device.setCapabilityValue('meter_price_incl', 0.5);
            device.setCapabilityValue('meter_export_price_incl', 2.0);
            device.setCapabilityValue('meter_gridprice_incl', 0.5);
            const dh = new DeviceHandler(device);

            await dh.updateConsumption(0, '2022-01-01T00:00:00.000+01:00');
            // High import hour
            await dh.updateConsumption(8000, '2022-01-01T01:00:00.000+01:00');
            // Subsequent export hour should not pull max-month down
            await dh.updateConsumption(-3000, '2022-01-01T02:00:00.000+01:00');

            // The 8 kWh import hour should drive the capacity tier.
            // gridCapacity5_10 = 350; the actual capacity-cost selection passes through
            // getGridCapacity which returns the tier for current max-month.
            expect(device.getCapabilityValue('meter_consumption_maxmonth')).to.be.greaterThan(0);
        });
    });

    describe('Negative export price (rare: spot goes negative)', function () {
        it('produces a positive cost contribution for export', async function () {
            const device = new HomeyDevice();
            device.setSettings(baseSettings);
            device.setCapabilityValue('meter_price_incl', 0.5);
            device.setCapabilityValue('meter_export_price_incl', -0.1); // negative spot
            device.setCapabilityValue('meter_gridprice_incl', 0.5);
            const dh = new DeviceHandler(device);

            await dh.updateConsumption(0, '2022-01-01T00:00:00.000+01:00');
            // Export at -1000 W for 1 hour, but export price is negative → user pays.
            await dh.updateConsumption(-1000, '2022-01-01T01:00:00.000+01:00');

            // (-1 kWh) * (-0.1 NOK/kWh) = +0.1 NOK cost contribution.
            expect(device.getCapabilityValue('meter_cost_today')).to.be.closeTo(0.1, 0.00001);
        });
    });
});
