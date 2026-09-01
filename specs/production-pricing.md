# Direction-aware pricing for exported energy

## Summary

`DeviceHandler.calculateUtilityCost` multiplies consumption by a single
`meter_price_incl` regardless of direction. For users who export energy to the
grid (e.g. with solar) — and especially under Norgespris, where the import
price is capped (e.g. 0.50 NOK/kWh) but exports are still paid at spot price —
this collapses two physically different prices into one, producing wrong totals
when negative consumption is fed in.

This spec adds an optional **export price** that is applied to the
negative-consumption portion of each interval, so users who export (solar,
battery feed-back, V2G, etc.) — particularly under a Norgespris cap — can
model both sides correctly while keeping existing single-price users unaffected.

## Root Cause

```ts
async calculateUtilityCost(consumption: number, startValues: StartValues) {
  const price = this.device.getCapabilityValue(`meter_price_incl`) || 0;
  const costToday = consumption * (Δt) * price;
  // ...
}
```

When `consumption` is negative (export), `costToday` becomes negative — i.e. a
revenue contribution — but at the **import** price. Real economics for users
who export to the grid:

| Direction | Price applied                                  |
|-----------|------------------------------------------------|
| Import    | Capped/spot price (`meter_price_incl`)         |
| Export    | Spot price (typically uncapped)                |

Under Norgespris these are different numbers. With the current code the
"reduction in bill" from each exported kWh is the capped 0.50 NOK rather than
the actual spot price the user receives.

## Impacted Areas

- `lib/DeviceHandler.ts`
  - `calculateUtilityCost` — split positive vs. negative power and apply
    different prices.
  - `updatePrice` — companion `updateExportPrice` for the flow action.
  - `calculateGridCost` and `calculateMaxConsumptionHour` — must continue to
    consume positive-only power: nettleie energy charges and capacity tiers
    apply to import only, never to export.
- `drivers/UtilityCostsDevice/driver.compose.json` — new capability
  `meter_export_price_incl` (mirrors `meter_price_incl` shape, same decimals,
  optional / not on by default).
- `.homeycompose/flow/actions/update_export_price.json` — new flow action card
  mirroring `update_price`.
- `app.ts` — register the new action card listener.
- `tests/` — coverage for export, mixed positive/negative intervals, and a
  fallback case where `meter_export_price_incl` is unset (existing behaviour).
- `README.md` / `CHANGELOG.md` — document the new flow action and capability.

## Implementation Outline

1. **Capability addition.** Add `meter_export_price_incl` to
   `UtilityCostsDevice` capabilities. Five-decimal price like the others. Title
   strings: `"Export price"` / `"Salgspris"`. The capability is added via a
   capability migration (existing devices auto-pick it up on init), matching
   how new capabilities have been introduced before.

2. **`updateExportPrice(price)` on `DeviceHandler`.** Mirrors `updatePrice` but
   writes to `meter_export_price_incl`. No grid-price coupling — exports don't
   pay nettleie.

3. **`calculateUtilityCost` change.** Replace the single-price multiplication
   with a direction-aware version:
   - `importPower = max(consumption, 0)`
   - `exportPower = max(-consumption, 0)`
   - `importCost = importPower * Δt * meter_price_incl`
   - `exportPrice = capability('meter_export_price_incl')` if set,
     else `meter_price_incl` (preserves today's behaviour for users who haven't
     configured an export price).
   - `exportRevenue = exportPower * Δt * exportPrice`
   - `costContribution = importCost - exportRevenue`
   The same shape applies to `meter_cost_today_excl` (using `_excl` prices on
   both sides).

4. **`calculateGridCost`.** Use `importPower` only — nettleie energy charge is
   not refunded on export.

5. **`calculateMaxConsumptionHour`.** Use `importPower` only — exports don't
   move you up a capacity tier.

6. **Flow action `update_export_price`.** New action card under
   `.homeycompose/flow/actions/update_export_price.json`. Same shape as
   `update_price.json`, different id and title. Wire in `app.ts` to call
   `device.onUpdateExportPrice(price) -> dh.updateExportPrice(price)`.

7. **`meter_financial_support` calculation.** Today this is a fixed formula
   `Math.max(0.9 * (price_excl - 0.75), 0)` applied to the same consumption
   variable. Exports should not contribute. Apply the formula to `importPower`
   only.

## Backward Compatibility

- Devices that never set `meter_export_price_incl` see today's behaviour
  unchanged — fallback path multiplies through with `meter_price_incl` for both
  directions, exactly as before.
- Devices that **do** set an export price get correct two-side accounting.
- No setting changes; the price is purely flow-driven, matching the existing
  `update_price` precedent.
- No version-bump-required migration logic — capability migration handles
  storage on existing devices.

## Testing

- Unit (in `tests/update_consumption_*.ts`):
  - Positive-only consumption: identical results to today (regression).
  - Negative-only consumption (pure export) with no export price set:
    identical to today (regression — falls back to single price).
  - Negative-only consumption with export price set:
    `meter_cost_today` shows the export at the export price (revenue, i.e.
    negative cost contribution).
  - Mixed positive/negative across two intervals with both prices set:
    `meter_cost_today` reflects `import * importPrice − export * exportPrice`.
  - Grid cost: zero for an export-only interval (was non-zero in the buggy
    single-price model).
  - Capacity tier: export does not move tier (uses import-only consumption).
- Integration / manual: flow with `update_export_price` action, verify
  capability changes and a `meter_cost_today` that drops when production
  exceeds consumption at high spot price.

## Out of scope

- Negative export prices (spot can occasionally go negative — user pays to
  export). The math handles this correctly as a sign flip, but no UI surfacing.
- Grid tariff on export. Some grid operators charge a small per-kWh fee on
  feed-in. If/when that becomes relevant, a separate
  `meter_export_grid_price_incl` would mirror today's grid-price split. Out of
  scope for this change — residential export is typically free or close to it
  in Norway today.
- Norgespris cap logic itself. The cap belongs in the user's `update_price`
  flow (e.g. compute `min(spot, 0.50)` in the flow and feed it to
  `update_price`); this change only models the export side correctly so the
  cap-as-flow approach actually produces correct totals.
