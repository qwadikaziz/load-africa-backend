/**
 * Enterprise Pricing Engine for Logistics
 * Authoritative single-source-of-truth freight quotation logic used across
 * Admin Portal, Live Rate Simulator, Homepage, and Customer Portal.
 */

const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();

// Standard currency rounding to 2 decimal places
const round2 = (value) => {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.round((num + Number.EPSILON) * 100) / 100;
};

const toFiniteNumber = (value, fallback) => {
  if (value === '' || value === null || value === undefined) return fallback;
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
};

// Default vehicle base rates (per km)
const DEFAULT_VEHICLE_RATES = {
  'Light Duty': { base_price_per_km: 12, capacity: 2000, speed_kmh: 60, badges: ['Cheapest'] },
  'Medium Duty': { base_price_per_km: 18, capacity: 8000, speed_kmh: 70, badges: ['Recommended'] },
  'Heavy Duty': { base_price_per_km: 30, capacity: 34000, speed_kmh: 80, badges: ['Fastest'] },
  'Refrigerated': { base_price_per_km: 25, capacity: 15000, speed_kmh: 65, badges: ['Premium'] },
};

/**
 * Reads real-time admin pricing rates from database.
 * SystemSetting (edited via Admin Portal) takes precedence over PricingConfig defaults.
 */
const getDynamicPricingConfig = async () => {
  const config = {
    RATE_LIGHT_DUTY: 12.00,
    RATE_MEDIUM_DUTY: 18.00,
    RATE_HEAVY_DUTY: 30.00,
    RATE_REFRIGERATED: 25.00,
    RATE_WEIGHT_PER_TON: 1.50,
    RATE_FUEL_SURCHARGE_PCT: 10.00,
    RATE_TOLL_PER_100KM: 50.00,
    RATE_VAT_PCT: 15.00,
    PLATFORM_FEE_PCT: 10.00,
    FLEET_PAYOUT_PCT: 70.00,
    DRIVER_PAYOUT_PCT: 20.00
  };

  try {
    // Load PricingConfig first as baseline defaults
    const pConfig = await prisma.pricingConfig.findFirst();
    if (pConfig) {
      if (pConfig.platform_fee_pct !== null && pConfig.platform_fee_pct !== undefined) {
        config.PLATFORM_FEE_PCT = Number(pConfig.platform_fee_pct);
      }
      if (pConfig.fleet_payout_pct !== null && pConfig.fleet_payout_pct !== undefined) {
        config.FLEET_PAYOUT_PCT = Number(pConfig.fleet_payout_pct);
      }
      if (pConfig.driver_payout_pct !== null && pConfig.driver_payout_pct !== undefined) {
        config.DRIVER_PAYOUT_PCT = Number(pConfig.driver_payout_pct);
      }
      if (pConfig.tax_rate !== null && pConfig.tax_rate !== undefined) {
        config.RATE_VAT_PCT = Number(pConfig.tax_rate);
      }
    }

    // Apply SystemSetting values last so Admin Portal updates always take effect immediately
    const settings = await prisma.systemSetting.findMany();
    settings.forEach(s => {
      const num = parseFloat(s.value);
      if (Number.isFinite(num)) config[s.key] = num;
    });
  } catch (e) {
    console.warn('Could not read dynamic pricing from db, using defaults');
  }

  return config;
};

const resolveVehicleCategory = (vehicleType, weightKg, customRates = {}) => {
  const rates = { ...DEFAULT_VEHICLE_RATES, ...customRates };
  if (rates[vehicleType]) return { ...rates[vehicleType], typeKey: vehicleType };

  const str = (vehicleType || '').toLowerCase();
  const normWeight = weightKg > 100 ? weightKg : weightKg * 1000;

  if (str.includes('refrigerated') || str.includes('coldroom') || str.includes('cool')) {
    return { ...rates['Refrigerated'], typeKey: 'Refrigerated' };
  }
  if (str.includes('light') || str.includes('bakkie') || str.includes('car') || str.includes('motorbike') || str.includes('bike') || normWeight <= 2000) {
    return { ...rates['Light Duty'], typeKey: 'Light Duty' };
  }
  if (str.includes('heavy') || str.includes('14-ton') || str.includes('22-ton') || str.includes('34-ton') || str.includes('tipper') || str.includes('flatbed') || normWeight > 8000) {
    return { ...rates['Heavy Duty'], typeKey: 'Heavy Duty' };
  }
  return { ...rates['Medium Duty'], typeKey: 'Medium Duty' };
};

/**
 * Pure freight pricing calculation:
 * 1. Base Fare      = Distance * Rate per KM
 * 2. Fuel Surcharge = Base Fare * (Fuel Surcharge % / 100)
 * 3. Toll Charges   = (Distance / 100) * Toll Rate per 100 KM
 * 4. Subtotal       = Base Fare + Fuel Surcharge + Toll Charges (+ optional Insurance)
 * 5. VAT            = Subtotal * (VAT % / 100)
 * 6. Final Total    = Subtotal + VAT
 */
const calculateFreightQuote = ({
  distanceKm = 0,
  ratePerKm = 18,
  fuelSurchargePct = 10,
  tollRatePer100Km = 50,
  vatPct = 15,
  insuranceCharge = 0,
  discount = 0
} = {}) => {
  const safeDistance = Math.max(0, toFiniteNumber(distanceKm, 0));
  const safeRate = Math.max(0, toFiniteNumber(ratePerKm, 0));
  const safeFuelPct = Math.max(0, toFiniteNumber(fuelSurchargePct, 0));
  const safeTollRate = Math.max(0, toFiniteNumber(tollRatePer100Km, 0));
  const safeVatPct = Math.max(0, toFiniteNumber(vatPct, 0));
  const safeInsurance = Math.max(0, round2(toFiniteNumber(insuranceCharge, 0)));
  const safeDiscount = Math.max(0, round2(toFiniteNumber(discount, 0)));

  const baseFare = round2(safeDistance * safeRate);
  const fuelSurcharge = round2((baseFare * safeFuelPct) / 100);
  const tollCharges = round2((safeDistance / 100) * safeTollRate);
  const subtotal = round2(Math.max(0, baseFare + fuelSurcharge + tollCharges + safeInsurance - safeDiscount));
  const vatAmount = round2((subtotal * safeVatPct) / 100);
  const grandTotal = round2(subtotal + vatAmount);

  return {
    distance_km: round2(safeDistance),
    rate_per_km: round2(safeRate),
    base_fare: baseFare,
    weight_charges: 0,
    fuel_surcharge_pct: safeFuelPct,
    fuel_surcharge: fuelSurcharge,
    toll_rate_per_100km: safeTollRate,
    toll_charges: tollCharges,
    insurance: safeInsurance,
    platform_fee: 0,
    subtotal,
    vat_pct: safeVatPct,
    tax: vatAmount,
    discount: safeDiscount,
    grand_total: grandTotal
  };
};

/**
 * Calculates a detailed quote for a given distance, weight, and vehicle.
 */
const calculateDetailedQuote = (distanceKm, weightKg, vehicleType, requirements = [], ratesConfig = {}) => {
  const customRates = ratesConfig.vehicleRates || {};
  const vehicle = resolveVehicleCategory(vehicleType, weightKg, customRates);
  if (!vehicle) throw new Error('Invalid vehicle type for quotation');

  const safeDistance = Math.max(0, toFiniteNumber(distanceKm, 0));
  const perKmRate = toFiniteNumber(ratesConfig.perKmRate, vehicle.base_price_per_km);
  const fuelPct = toFiniteNumber(ratesConfig.fuelPct, 10);
  const tollRate = toFiniteNumber(ratesConfig.tollRate, 50);
  const vatPct = toFiniteNumber(ratesConfig.vatPct, 15);

  // Optional explicit insurance requirement
  const rawBaseFare = round2(safeDistance * perKmRate);
  const insuranceCharge = Array.isArray(requirements) && requirements.includes('INSURANCE')
    ? round2(rawBaseFare * 0.05)
    : 0;

  const breakdown = calculateFreightQuote({
    distanceKm: safeDistance,
    ratePerKm: perKmRate,
    fuelSurchargePct: fuelPct,
    tollRatePer100Km: tollRate,
    vatPct,
    insuranceCharge
  });

  // Calculate ETA (simple duration)
  const durationHours = safeDistance / vehicle.speed_kmh;
  const deliveryTime = new Date();
  deliveryTime.setHours(deliveryTime.getHours() + durationHours);

  return {
    vehicle_type: vehicleType,
    capacity_kg: vehicle.capacity,
    eta_hours: durationHours.toFixed(1),
    estimated_delivery: deliveryTime,
    badges: vehicle.badges,
    breakdown
  };
};

/**
 * Recommends available vehicles for a given route and weight using dynamic rates.
 */
const recommendVehicles = (distanceKm, weightKg, requirements = [], ratesConfig = {}) => {
  const options = [];
  const vehicleRates = ratesConfig.vehicleRates || {};

  for (const [type, specs] of Object.entries(DEFAULT_VEHICLE_RATES)) {
    const normWeight = weightKg > 100 ? weightKg : weightKg * 1000;
    if (normWeight > specs.capacity) continue;
    if (requirements.includes('TEMPERATURE_CONTROL') && type !== 'Refrigerated') continue;

    const mergedSpecs = vehicleRates[type] ? { ...specs, ...vehicleRates[type] } : specs;
    const quote = calculateDetailedQuote(distanceKm, weightKg, type, requirements, {
      ...ratesConfig,
      perKmRate: mergedSpecs.base_price_per_km
    });
    options.push(quote);
  }

  return options.sort((a, b) => a.breakdown.grand_total - b.breakdown.grand_total);
};

module.exports = {
  round2,
  calculateFreightQuote,
  calculateDetailedQuote,
  recommendVehicles,
  getDynamicPricingConfig,
  DEFAULT_VEHICLE_RATES
};
