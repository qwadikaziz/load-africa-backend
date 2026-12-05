const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();
const { geocodeAddress } = require('../utils/geocode');

const ELIGIBLE_FLEET_STATUSES = ['ACTIVE', 'APPROVED'];
const ELIGIBLE_VEHICLE_STATUSES = ['REGISTERED', 'ACTIVE', 'AVAILABLE'];
const DEFAULT_PRIMARY_RADIUS_KM = 50;
const DEFAULT_EXPANDED_RADIUS_KM = 250;

/**
 * Haversine formula to calculate straight-line distance in km between two lat/lng points.
 */
function calculateDistance(lat1, lon1, lat2, lon2) {
  if (
    lat1 === null || lat1 === undefined || lon1 === null || lon1 === undefined ||
    lat2 === null || lat2 === undefined || lon2 === null || lon2 === undefined
  ) {
    return Infinity;
  }
  const nLat1 = Number(lat1);
  const nLon1 = Number(lon1);
  const nLat2 = Number(lat2);
  const nLon2 = Number(lon2);
  if (!Number.isFinite(nLat1) || !Number.isFinite(nLon1) || !Number.isFinite(nLat2) || !Number.isFinite(nLon2)) {
    return Infinity;
  }
  const R = 6371; // Earth radius in km
  const dLat = (nLat2 - nLat1) * Math.PI / 180;
  const dLon = (nLon2 - nLon1) * Math.PI / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(nLat1 * Math.PI / 180) * Math.cos(nLat2 * Math.PI / 180) *
    Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

/**
 * Treats date-only expiry dates (stored as midnight UTC 00:00:00.000Z) as valid
 * until the end of that calendar day (23:59:59.999Z).
 */
function isDateExpired(dateVal, now = new Date()) {
  if (!dateVal) return false;
  const d = new Date(dateVal);
  if (isNaN(d.getTime())) return false;
  if (
    d.getUTCHours() === 0 &&
    d.getUTCMinutes() === 0 &&
    d.getUTCSeconds() === 0 &&
    d.getUTCMilliseconds() === 0
  ) {
    d.setUTCHours(23, 59, 59, 999);
  }
  return d < now;
}

/**
 * Checks whether a vehicle's capacity can handle the booking cargo weight.
 * Handles both tons-to-tons (e.g. 4T vs 4T) and kg-to-kg (e.g. 15000kg vs 8000kg),
 * as well as mixed units safely.
 */
function isCapacitySufficient(vehicleCapacity, bookingWeight) {
  if (!bookingWeight || Number(bookingWeight) <= 0) return true;
  if (vehicleCapacity === null || vehicleCapacity === undefined || Number(vehicleCapacity) <= 0) return true;

  let cap = Number(vehicleCapacity);
  let wt = Number(bookingWeight);

  // Normalize if one value appears to be in kg (>100) and the other in tons (<=100)
  if (cap > 100 && wt <= 100) {
    wt = wt * 1000;
  } else if (cap <= 100 && wt > 100) {
    cap = cap * 1000;
  }

  return cap >= wt * 0.8;
}

/**
 * Checks whether a vehicle matches the booking's requested vehicle category/type.
 */
function isVehicleTypeMatching(vehicle, requestedVehicle) {
  if (!requestedVehicle || requestedVehicle.trim() === '' || requestedVehicle.toLowerCase() === 'any') {
    return true;
  }
  const reqVeh = requestedVehicle.trim().toLowerCase();
  const vehType = (vehicle.vehicle_type || '').trim().toLowerCase();
  const catName = (vehicle.category?.name || '').trim().toLowerCase();
  const catId = (vehicle.category_id || '').trim().toLowerCase();

  return (
    (vehType && (vehType.includes(reqVeh) || reqVeh.includes(vehType))) ||
    (catName && (catName.includes(reqVeh) || reqVeh.includes(catName))) ||
    (catId && reqVeh === catId)
  );
}

/**
 * Reads configurable primary & expanded service radii from SystemSetting.
 */
async function getMatchRadiusConfig() {
  let primaryRadiusKm = DEFAULT_PRIMARY_RADIUS_KM;
  let expandedRadiusKm = DEFAULT_EXPANDED_RADIUS_KM;

  try {
    const settings = await prisma.systemSetting.findMany({
      where: { key: { in: ['MATCH_RADIUS_KM', 'EXPANDED_MATCH_RADIUS_KM'] } }
    });
    for (const s of settings) {
      const val = parseFloat(s.value);
      if (s.key === 'MATCH_RADIUS_KM' && Number.isFinite(val) && val > 0) {
        primaryRadiusKm = val;
      }
      if (s.key === 'EXPANDED_MATCH_RADIUS_KM' && Number.isFinite(val) && val > 0) {
        expandedRadiusKm = val;
      }
    }
  } catch (err) {
    // Use defaults
  }

  if (expandedRadiusKm < primaryRadiusKm) {
    expandedRadiusKm = Math.max(primaryRadiusKm * 3, DEFAULT_EXPANDED_RADIUS_KM);
  }

  return { primaryRadiusKm, expandedRadiusKm };
}

/**
 * Safe IN_APP notification helper (non-throwing so notification errors never break booking transactions).
 */
async function createInAppNotification({ recipientId, recipientEmail, recipientPhone, title, content }) {
  try {
    await prisma.notification.create({
      data: {
        type: 'IN_APP',
        status: 'SENT',
        recipient_id: recipientId || null,
        recipient_email: recipientEmail || null,
        recipient_phone: recipientPhone || null,
        title: title || 'LoadAfrica Notification',
        content: content || ''
      }
    });
  } catch (err) {
    console.warn('[MatchingService] Notification creation warning:', err.message);
  }
}

/**
 * Notifies active Admins and Brokers when a booking requires manual dispatch intervention.
 */
async function notifyManualActionRequired(booking, reason) {
  try {
    const recipients = await prisma.user.findMany({
      where: {
        role: { in: ['ADMIN', 'SUPER_ADMIN', 'BROKER'] },
        status: 'ACTIVE',
        is_deleted: false
      },
      select: { id: true, email: true, phone: true }
    });

    const title = `Manual Dispatch Required — Booking #${booking.id.slice(0, 8)}`;
    const content = `Booking from ${booking.pickup_address || 'Unknown'} to ${booking.delivery_address || 'Unknown'} (${booking.requested_vehicle || 'Any Vehicle'}) requires manual fleet/driver assignment. Reason: ${reason}`;

    for (const r of recipients) {
      await createInAppNotification({
        recipientId: r.id,
        recipientEmail: r.email,
        recipientPhone: r.phone,
        title,
        content
      });
    }
  } catch (err) {
    console.warn('[MatchingService] Admin/Broker notification warning:', err.message);
  }
}

/**
 * SHARED ELIGIBILITY & LOCATION-BASED FLEET MATCHING HELPER:
 * 1. Uses Customer's PICKUP latitude & longitude as primary matching reference.
 * 2. Evaluates ALL active/approved Fleet Owners (never short-circuiting depot locations).
 * 3. Validates fleet active status, driver availability & compliance, vehicle availability,
 *    vehicle type/category, and capacity.
 * 4. Computes actual Haversine distance from pickup GPS to Fleet Owner's best verified
 *    GPS coordinate (fresh Driver GPS -> Fleet Depot GPS -> Driver last-known GPS -> geocoded address).
 * 5. Never matches by city name text alone; validates actual distance against primary service
 *    radius first, then expands to nearby serviceable radius if no local fleet is available.
 * 6. Prioritizes the closest eligible Fleet Owner.
 */
async function findClosestEligibleTransporter(booking, excludedInput = []) {
  const pLat = booking.pickup_coords_lat;
  const pLng = booking.pickup_coords_lng;

  if (
    pLat === null || pLat === undefined || pLng === null || pLng === undefined ||
    !Number.isFinite(Number(pLat)) || !Number.isFinite(Number(pLng))
  ) {
    return { success: false, error: 'Pickup coordinates are missing' };
  }

  // Normalize backwards-compatible excludedInput (array of driverIds OR options object)
  let explicitDriverExclusions = [];
  let explicitFleetExclusions = [];
  let overridePrimaryRadius = null;
  let overrideExpandedRadius = null;
  let disableNetworkGeocode = false;

  if (Array.isArray(excludedInput)) {
    explicitDriverExclusions = excludedInput.flat().filter(Boolean);
  } else if (excludedInput && typeof excludedInput === 'object') {
    explicitDriverExclusions = (excludedInput.excludedDriverIds || []).flat().filter(Boolean);
    explicitFleetExclusions = (excludedInput.excludedFleetOwnerIds || []).flat().filter(Boolean);
    if (Number.isFinite(Number(excludedInput.primaryRadiusKm))) {
      overridePrimaryRadius = Number(excludedInput.primaryRadiusKm);
    }
    if (Number.isFinite(Number(excludedInput.expandedRadiusKm))) {
      overrideExpandedRadius = Number(excludedInput.expandedRadiusKm);
    }
    disableNetworkGeocode = Boolean(excludedInput.disableNetworkGeocode);
  }

  // Fetch all previously rejected LoadOffers & BookingAssignments for this booking
  const [rejectedOffers, rejectedAssignments, radiusConfig] = await Promise.all([
    prisma.loadOffer.findMany({
      where: { booking_id: booking.id, status: 'REJECTED' },
      select: { driver_id: true, fleet_owner_id: true }
    }),
    prisma.bookingAssignment.findMany({
      where: { booking_id: booking.id, status: 'REJECTED' },
      select: { driver_id: true, fleet_owner_id: true }
    }),
    getMatchRadiusConfig()
  ]);

  const primaryRadiusKm = overridePrimaryRadius ?? radiusConfig.primaryRadiusKm;
  const expandedRadiusKm = overrideExpandedRadius ?? Math.max(radiusConfig.expandedRadiusKm, primaryRadiusKm);

  const excludedDriverIds = new Set([
    ...explicitDriverExclusions,
    ...rejectedOffers.map(o => o.driver_id).filter(Boolean),
    ...rejectedAssignments.map(a => a.driver_id).filter(Boolean)
  ]);

  const excludedFleetOwnerIds = new Set([
    ...explicitFleetExclusions,
    ...rejectedOffers.map(o => o.fleet_owner_id).filter(Boolean)
  ]);

  const now = new Date();
  const thirtyMinsAgo = new Date(Date.now() - 30 * 60 * 1000);

  // Query all active/approved Fleet Owners along with their active drivers and vehicles
  const fleets = await prisma.fleetOwner.findMany({
    where: {
      id: { notIn: Array.from(excludedFleetOwnerIds) },
      status: { in: ELIGIBLE_FLEET_STATUSES },
      is_deleted: false,
      user: { status: 'ACTIVE', is_deleted: false }
    },
    include: {
      user: true,
      vehicles: {
        where: { is_deleted: false },
        include: {
          category: true,
          assignments: {
            where: {
              status: { in: ['ACTIVE', 'PENDING'] },
              booking: { status: { notIn: ['COMPLETED', 'CANCELLED', 'REJECTED', 'CLOSED'] } }
            }
          }
        }
      },
      drivers: {
        where: {
          id: { notIn: Array.from(excludedDriverIds) },
          status: 'AVAILABLE',
          is_deleted: false,
          user: { status: 'ACTIVE', is_deleted: false }
        },
        include: {
          user: true,
          profile: true,
          approval: true,
          assigned_vehicle: {
            include: {
              category: true,
              assignments: {
                where: {
                  status: { in: ['ACTIVE', 'PENDING'] },
                  booking: { status: { notIn: ['COMPLETED', 'CANCELLED', 'REJECTED', 'CLOSED'] } }
                }
              }
            }
          },
          assignments: {
            where: {
              status: { in: ['ACTIVE', 'PENDING'] },
              booking: { status: { notIn: ['COMPLETED', 'CANCELLED', 'REJECTED', 'CLOSED'] } }
            }
          }
        }
      }
    }
  });

  if (fleets.length === 0) {
    return { success: false, error: 'No active eligible Fleet Owners available' };
  }

  const eligibleFleetCandidates = [];
  let foundAnyValidLocation = false;

  for (const fleet of fleets) {
    // 1. Filter eligible vehicles belonging to this Fleet Owner
    const eligibleVehicles = (fleet.vehicles || []).filter(v => {
      if (!v || v.is_deleted) return false;
      if (v.status && !ELIGIBLE_VEHICLE_STATUSES.includes(v.status.toUpperCase())) return false;
      if (v.assignments && v.assignments.length > 0) return false;
      if (isDateExpired(v.fitness_expiry, now)) return false;
      if (isDateExpired(v.insurance_expiry, now)) return false;
      if (!isCapacitySufficient(v.capacity, booking.weight)) return false;
      if (!isVehicleTypeMatching(v, booking.requested_vehicle)) return false;
      return true;
    });

    if (eligibleVehicles.length === 0) continue;
    const eligibleVehicleMap = new Map(eligibleVehicles.map(v => [v.id, v]));

    // 2. Filter eligible available drivers belonging to this Fleet Owner
    const eligibleDrivers = (fleet.drivers || []).filter(d => {
      if (!d || d.is_deleted) return false;
      if (d.status !== 'AVAILABLE') return false;
      if (d.approval && d.approval.status === 'REJECTED') return false;
      if (isDateExpired(d.license_expiry, now)) return false;
      if (d.assignments && d.assignments.length > 0) return false;
      return true;
    });

    if (eligibleDrivers.length === 0) continue;

    // 3. Resolve best verified GPS coordinates for this Fleet Owner (never city-name text match)
    let depotLat = fleet.location_lat;
    let depotLng = fleet.location_lng;

    // Opportunistically geocode Fleet Owner address if depot coords are missing and no fresh driver GPS exists
    const hasFreshDriverGps = eligibleDrivers.some(
      d =>
        d.profile &&
        d.profile.gps_lat !== null &&
        d.profile.gps_lng !== null &&
        d.profile.updated_at &&
        new Date(d.profile.updated_at) >= thirtyMinsAgo
    );

    if (
      (depotLat === null || depotLat === undefined || depotLng === null || depotLng === undefined) &&
      !hasFreshDriverGps &&
      fleet.address &&
      !disableNetworkGeocode
    ) {
      const geocoded = await geocodeAddress(fleet.address);
      if (geocoded) {
        depotLat = geocoded.lat;
        depotLng = geocoded.lng;
        // Persist resolved coordinates on FleetOwner asynchronously (non-blocking)
        prisma.fleetOwner
          .update({
            where: { id: fleet.id },
            data: { location_lat: depotLat, location_lng: depotLng }
          })
          .catch(() => {});
      }
    }

    // Evaluate best driver+vehicle+location option within this fleet
    let bestOptionForFleet = null;

    for (const driver of eligibleDrivers) {
      // Prefer driver's already-assigned eligible vehicle; otherwise pair with an eligible fleet vehicle
      const matchedVehicle =
        (driver.assigned_vehicle_id && eligibleVehicleMap.get(driver.assigned_vehicle_id)) ||
        eligibleVehicles[0];

      if (!matchedVehicle) continue;

      let lat = null;
      let lng = null;
      let locationSource = null;

      if (
        driver.profile &&
        driver.profile.gps_lat !== null &&
        driver.profile.gps_lng !== null &&
        driver.profile.updated_at &&
        new Date(driver.profile.updated_at) >= thirtyMinsAgo
      ) {
        lat = Number(driver.profile.gps_lat);
        lng = Number(driver.profile.gps_lng);
        locationSource = 'GPS';
      } else if (depotLat !== null && depotLat !== undefined && depotLng !== null && depotLng !== undefined) {
        lat = Number(depotLat);
        lng = Number(depotLng);
        locationSource = fleet.location_lat !== null ? 'DEPOT' : 'DEPOT_GEOCODED';
      } else if (driver.profile && driver.profile.gps_lat !== null && driver.profile.gps_lng !== null) {
        lat = Number(driver.profile.gps_lat);
        lng = Number(driver.profile.gps_lng);
        locationSource = 'DRIVER_LAST_GPS';
      }

      if (lat === null || lng === null || !Number.isFinite(lat) || !Number.isFinite(lng)) {
        continue;
      }

      foundAnyValidLocation = true;
      const dist = calculateDistance(pLat, pLng, lat, lng);

      if (!bestOptionForFleet || dist < bestOptionForFleet.distanceKm) {
        bestOptionForFleet = {
          lat,
          lng,
          distanceKm: dist,
          driver,
          fleetOwner: fleet,
          fleetOwnerId: fleet.id,
          vehicle: matchedVehicle,
          locationSource
        };
      }
    }

    if (bestOptionForFleet) {
      eligibleFleetCandidates.push(bestOptionForFleet);
    }
  }

  if (eligibleFleetCandidates.length === 0) {
    return {
      success: false,
      error: foundAnyValidLocation
        ? 'Nearby transporters found, but none satisfy vehicle capacity, category, compliance, or availability requirements'
        : 'No active eligible Fleet Owners with valid GPS/depot coordinates found'
    };
  }

  // Sort all eligible Fleet Owners strictly by pickup distance ascending
  eligibleFleetCandidates.sort((a, b) => a.distanceKm - b.distanceKm);

  // Tier 1: Prioritize closest eligible Fleet Owner within primary local service radius
  const localMatches = eligibleFleetCandidates.filter(c => c.distanceKm <= primaryRadiusKm);
  let closestMatch = null;
  let matchTier = 'PRIMARY';

  if (localMatches.length > 0) {
    closestMatch = localMatches[0];
    matchTier = 'PRIMARY';
  } else {
    // Tier 2: Expand to nearby serviceable radius if no immediate local fleet is available
    const expandedMatches = eligibleFleetCandidates.filter(c => c.distanceKm <= expandedRadiusKm);
    if (expandedMatches.length > 0) {
      closestMatch = expandedMatches[0];
      matchTier = 'EXPANDED';
    }
  }

  if (!closestMatch) {
    const nearestDist = Math.round(eligibleFleetCandidates[0].distanceKm);
    return {
      success: false,
      error: `Closest eligible Fleet Owner is outside the serviceable radius (${nearestDist} km > ${expandedRadiusKm} km)`
    };
  }

  const minDistance = closestMatch.distanceKm;
  // ETA Calculation (60 km/h avg speed + 15 min handling buffer)
  const hoursToPickup = minDistance / 60;
  const estimatedDurationMins = Math.round(hoursToPickup * 60 + 15);
  const estimatedPickupTime = new Date(Date.now() + estimatedDurationMins * 60 * 1000);

  return {
    success: true,
    closestMatch,
    distanceKm: parseFloat(minDistance.toFixed(2)),
    estimatedDurationMins,
    estimatedPickupTime,
    matchTier,
    primaryRadiusKm,
    expandedRadiusKm,
    rankedCandidatesCount: eligibleFleetCandidates.length
  };
}

/**
 * Primary Transporter Matching Function:
 * Searches for closest ELIGIBLE Fleet Owner based on pickup GPS coordinates,
 * calculates ETA, updates booking to TRANSPORTER_AVAILABLE -> PAYMENT_PENDING,
 * creates/updates a single HELD_PENDING_PAYMENT LoadOffer (preventing duplicates),
 * and prepares Draft Invoice for pre-payment.
 */
async function calculateETAAndPreparePayment(bookingId, excludedInput = [], io = null) {
  try {
    const booking = await prisma.booking.findUnique({
      where: { id: bookingId },
      include: { quotes: true }
    });

    if (!booking) throw new Error('Booking not found');

    const setManualAction = async (reason) => {
      console.log(`[MatchingService] ${reason}. Setting status to MANUAL_ACTION_REQUIRED.`);
      await prisma.booking.update({
        where: { id: bookingId },
        data: { status: 'MANUAL_ACTION_REQUIRED' }
      });
      await prisma.trackingHistory.create({
        data: {
          booking_id: bookingId,
          status: 'MANUAL_ACTION_REQUIRED',
          remarks: `Automated matching failed: ${reason}`,
          updated_by: 'SYSTEM'
        }
      });
      await notifyManualActionRequired(booking, reason);
      if (io) {
        io.emit(`booking_status_updated_${bookingId}`, { status: 'MANUAL_ACTION_REQUIRED', message: reason });
      }
      return { success: false, message: reason };
    };

    // Run strict pickup-location eligibility & distance ranking
    const result = await findClosestEligibleTransporter(booking, excludedInput);

    if (!result.success) {
      return setManualAction(result.error);
    }

    const { closestMatch, distanceKm, estimatedPickupTime, matchTier } = result;
    const fleetOwnerId = closestMatch.fleetOwnerId;
    const matchedDriverId = closestMatch.driver.id;

    // Execute atomic transaction for state persistence (with duplicate offer guard)
    await prisma.$transaction(async (tx) => {
      // 1. Update Booking -> TRANSPORTER_AVAILABLE with ETA & distance
      await tx.booking.update({
        where: { id: bookingId },
        data: {
          status: 'TRANSPORTER_AVAILABLE',
          estimated_pickup_time: estimatedPickupTime,
          estimated_distance: distanceKm
        }
      });

      await tx.trackingHistory.create({
        data: {
          booking_id: bookingId,
          status: 'TRANSPORTER_AVAILABLE',
          remarks: `Closest eligible Fleet Owner matched (${closestMatch.locationSource}, ${matchTier} radius). Distance: ${distanceKm} km. Pickup ETA: ${estimatedPickupTime.toLocaleString()}.`,
          updated_by: 'SYSTEM'
        }
      });

      // 2. Duplicate-safe HELD LoadOffer creation/update for this Fleet Owner
      const existingActiveOffer = await tx.loadOffer.findFirst({
        where: {
          booking_id: bookingId,
          fleet_owner_id: fleetOwnerId,
          status: { in: ['HELD_PENDING_PAYMENT', 'PENDING', 'ACCEPTED_BY_FLEET', 'ACCEPTED'] }
        }
      });

      if (existingActiveOffer) {
        if (existingActiveOffer.status === 'HELD_PENDING_PAYMENT') {
          await tx.loadOffer.update({
            where: { id: existingActiveOffer.id },
            data: {
              driver_id: matchedDriverId,
              distance_km: distanceKm,
              estimated_pickup_time: estimatedPickupTime
            }
          });
        }
      } else {
        // Cancel any stale HELD offers for other fleets on this booking
        await tx.loadOffer.updateMany({
          where: { booking_id: bookingId, status: 'HELD_PENDING_PAYMENT', fleet_owner_id: { not: fleetOwnerId } },
          data: { status: 'SUPERSEDED' }
        });

        await tx.loadOffer.create({
          data: {
            booking_id: bookingId,
            fleet_owner_id: fleetOwnerId,
            driver_id: matchedDriverId,
            status: 'HELD_PENDING_PAYMENT',
            distance_km: distanceKm,
            estimated_pickup_time: estimatedPickupTime
          }
        });
      }

      // 3. Generate Draft Invoice if not present
      const existingInvoice = await tx.invoice.findFirst({ where: { booking_id: bookingId } });
      if (!existingInvoice) {
        const quote = booking.quotes?.[0];
        const grandTotal = quote ? Number(quote.grand_total) : 1500;
        const taxAmt = quote && quote.tax !== undefined && quote.tax !== null ? Number(quote.tax) : 0;
        const subAmt = Number((grandTotal - taxAmt).toFixed(2));
        await tx.invoice.create({
          data: {
            invoice_no: `INV-${Math.floor(100000 + Math.random() * 900000)}`,
            booking_id: bookingId,
            customer_id: booking.customer_id,
            amount: subAmt,
            tax_amount: taxAmt,
            total_amount: grandTotal,
            status: 'DRAFT'
          }
        });
      }

      // 4. Move Booking -> PAYMENT_PENDING for customer checkout
      await tx.booking.update({
        where: { id: bookingId },
        data: { status: 'PAYMENT_PENDING' }
      });

      await tx.trackingHistory.create({
        data: {
          booking_id: bookingId,
          status: 'PAYMENT_PENDING',
          remarks: 'Pre-payment ETA established. Booking ready for customer checkout.',
          updated_by: 'SYSTEM'
        }
      });
    });

    if (io) {
      io.emit(`booking_status_updated_${bookingId}`, {
        status: 'PAYMENT_PENDING',
        estimatedPickupTime,
        distanceKm
      });
    }

    console.log(`[MatchingService] Successfully matched closest eligible Fleet Owner ${fleetOwnerId} (${distanceKm} km) for booking ${bookingId}. Awaiting Payment.`);
    return {
      success: true,
      message: 'Eligible transporter found. Pickup ETA established. Awaiting customer payment.',
      fleetOwnerId,
      matchedDriverId,
      distanceKm,
      estimatedPickupTime,
      matchTier
    };
  } catch (error) {
    console.error('[MatchingService] Error in calculateETAAndPreparePayment:', error);
    return { success: false, message: error.message };
  }
}

/**
 * Called when Customer completes payment.
 * 1. Prevents duplicate Fleet Owner requests if an active offer already exists.
 * 2. Releases HELD_PENDING_PAYMENT offer to the Fleet Owner Portal (status: PENDING).
 * 3. If no HELD offer exists (e.g. booking paid while in MANUAL_ACTION_REQUIRED),
 *    runs pickup-location matching immediately and either dispatches to the closest
 *    eligible Fleet Owner or sets MANUAL_ACTION_REQUIRED + notifies Admins/Brokers.
 */
async function dispatchLoad(bookingId, io = null, options = {}) {
  try {
    const booking = await prisma.booking.findUnique({ where: { id: bookingId } });
    if (!booking) return { success: false, message: 'Booking not found' };

    // Duplicate prevention: if an active fleet/driver offer already exists, do not create another
    const existingActiveOffer = await prisma.loadOffer.findFirst({
      where: {
        booking_id: bookingId,
        status: { in: ['PENDING', 'ACCEPTED_BY_FLEET', 'ACCEPTED'] }
      },
      orderBy: { created_at: 'desc' }
    });

    if (existingActiveOffer) {
      console.log(`[MatchingService] Active LoadOffer ${existingActiveOffer.id} (${existingActiveOffer.status}) already exists for booking ${bookingId}. Skipping duplicate dispatch.`);
      return {
        success: true,
        duplicatePrevented: true,
        offerId: existingActiveOffer.id,
        fleetOwnerId: existingActiveOffer.fleet_owner_id
      };
    }

    let heldOffer = await prisma.loadOffer.findFirst({
      where: { booking_id: bookingId, status: 'HELD_PENDING_PAYMENT' },
      include: { fleet_owner: { include: { user: true } } },
      orderBy: { created_at: 'desc' }
    });

    // If no HELD offer existed before payment, perform fresh pickup-location matching now
    if (!heldOffer) {
      const matchResult = await findClosestEligibleTransporter(booking, options);

      if (!matchResult.success) {
        const reason = matchResult.error;
        await prisma.$transaction(async (tx) => {
          await tx.booking.update({
            where: { id: bookingId },
            data: { status: 'MANUAL_ACTION_REQUIRED' }
          });
          await tx.trackingHistory.create({
            data: {
              booking_id: bookingId,
              status: 'MANUAL_ACTION_REQUIRED',
              remarks: `Payment verified, but automated dispatch could not find an eligible Fleet Owner: ${reason}`,
              updated_by: 'SYSTEM'
            }
          });
        });

        await notifyManualActionRequired(booking, reason);
        if (io) {
          io.emit(`booking_status_updated_${bookingId}`, { status: 'MANUAL_ACTION_REQUIRED', message: reason });
        }
        return { success: false, status: 'MANUAL_ACTION_REQUIRED', message: reason };
      }

      const { closestMatch, distanceKm, estimatedPickupTime, matchTier } = matchResult;

      const createdOffer = await prisma.$transaction(async (tx) => {
        const offer = await tx.loadOffer.create({
          data: {
            booking_id: bookingId,
            fleet_owner_id: closestMatch.fleetOwnerId,
            driver_id: closestMatch.driver.id,
            status: 'PENDING',
            distance_km: distanceKm,
            estimated_pickup_time: estimatedPickupTime
          }
        });

        await tx.booking.update({
          where: { id: bookingId },
          data: {
            status: 'TRANSPORTER_ASSIGNMENT',
            estimated_pickup_time: estimatedPickupTime,
            estimated_distance: distanceKm
          }
        });

        await tx.trackingHistory.create({
          data: {
            booking_id: bookingId,
            status: 'TRANSPORTER_ASSIGNMENT',
            remarks: `Payment confirmed. Matched closest eligible Fleet Owner (${closestMatch.locationSource}, ${matchTier} radius, ${distanceKm} km) and dispatched to Fleet Portal.`,
            updated_by: 'SYSTEM'
          }
        });

        return offer;
      });

      await createInAppNotification({
        recipientId: closestMatch.fleetOwner?.user?.id,
        recipientEmail: closestMatch.fleetOwner?.user?.email,
        recipientPhone: closestMatch.fleetOwner?.user?.phone,
        title: `New Load Request — ${booking.cargo_name || 'Cargo Shipment'}`,
        content: `New paid booking from ${booking.pickup_address} to ${booking.delivery_address} (${distanceKm} km from your location). Open Fleet Requests to accept and assign a driver.`
      });

      if (io) {
        io.emit(`load_dispatched_${closestMatch.fleetOwnerId}`, { bookingId, offerId: createdOffer.id });
        io.emit(`booking_status_updated_${bookingId}`, { status: 'TRANSPORTER_ASSIGNMENT', estimatedPickupTime, distanceKm });
      }

      console.log(`[MatchingService] Matched & dispatched Load ${bookingId} to Fleet Owner ${closestMatch.fleetOwnerId} (${distanceKm} km).`);
      return {
        success: true,
        offerId: createdOffer.id,
        fleetOwnerId: closestMatch.fleetOwnerId,
        distanceKm
      };
    }

    // Release existing HELD_PENDING_PAYMENT offer to Fleet Owner
    await prisma.$transaction(async (tx) => {
      await tx.loadOffer.update({
        where: { id: heldOffer.id },
        data: { status: 'PENDING' }
      });

      await tx.booking.update({
        where: { id: bookingId },
        data: { status: 'TRANSPORTER_ASSIGNMENT' }
      });

      await tx.trackingHistory.create({
        data: {
          booking_id: bookingId,
          status: 'TRANSPORTER_ASSIGNMENT',
          remarks: 'Payment confirmed. Load assignment dispatched to matched Fleet Owner.',
          updated_by: 'SYSTEM'
        }
      });
    });

    await createInAppNotification({
      recipientId: heldOffer.fleet_owner?.user?.id,
      recipientEmail: heldOffer.fleet_owner?.user?.email,
      recipientPhone: heldOffer.fleet_owner?.user?.phone,
      title: `New Load Request — ${booking.cargo_name || 'Cargo Shipment'}`,
      content: `New paid booking from ${booking.pickup_address} to ${booking.delivery_address}. Open Fleet Requests to accept and assign a driver.`
    });

    if (io) {
      io.emit(`load_dispatched_${heldOffer.fleet_owner_id}`, { bookingId, offerId: heldOffer.id });
      io.emit(`booking_status_updated_${bookingId}`, { status: 'TRANSPORTER_ASSIGNMENT' });
    }

    console.log(`[MatchingService] Dispatched Load ${bookingId} to Fleet Owner ${heldOffer.fleet_owner_id}.`);
    return {
      success: true,
      offerId: heldOffer.id,
      fleetOwnerId: heldOffer.fleet_owner_id,
      distanceKm: heldOffer.distance_km
    };
  } catch (error) {
    console.error('[MatchingService] Error in dispatchLoad:', error);
    return { success: false, message: error.message };
  }
}

/**
 * Fallback Matching: Re-runs strict pickup-location eligibility evaluation when a
 * Fleet Owner or Driver rejects an offer, excluding all previously rejecting fleets/drivers.
 */
async function fallbackMatching(bookingId, rejectedInfo = null, io = null) {
  try {
    console.log(`[MatchingService] Rejection occurred on booking ${bookingId}. Running fallback...`);

    const booking = await prisma.booking.findUnique({ where: { id: bookingId } });
    if (!booking) return { success: false, message: 'Booking not found' };

    const setManualAction = async (reason) => {
      await prisma.booking.update({
        where: { id: bookingId },
        data: { status: 'MANUAL_ACTION_REQUIRED' }
      });
      await prisma.trackingHistory.create({
        data: {
          booking_id: bookingId,
          status: 'MANUAL_ACTION_REQUIRED',
          remarks: `Automated fallback matching failed: ${reason}`,
          updated_by: 'SYSTEM'
        }
      });
      await notifyManualActionRequired(booking, reason);
      if (io) {
        io.emit(`booking_status_updated_${bookingId}`, { status: 'MANUAL_ACTION_REQUIRED', message: reason });
      }
      return { success: false, status: 'MANUAL_ACTION_REQUIRED', message: reason };
    };

    const extraDriverIds = [];
    const extraFleetIds = [];

    if (typeof rejectedInfo === 'string' && rejectedInfo) {
      extraDriverIds.push(rejectedInfo);
    } else if (Array.isArray(rejectedInfo)) {
      extraDriverIds.push(...rejectedInfo.flat().filter(Boolean));
    } else if (rejectedInfo && typeof rejectedInfo === 'object') {
      if (rejectedInfo.rejectedDriverId) extraDriverIds.push(rejectedInfo.rejectedDriverId);
      if (Array.isArray(rejectedInfo.excludedDriverIds)) extraDriverIds.push(...rejectedInfo.excludedDriverIds);
      if (rejectedInfo.rejectedFleetOwnerId) extraFleetIds.push(rejectedInfo.rejectedFleetOwnerId);
      if (Array.isArray(rejectedInfo.excludedFleetOwnerIds)) extraFleetIds.push(...rejectedInfo.excludedFleetOwnerIds);
    }

    const result = await findClosestEligibleTransporter(booking, {
      excludedDriverIds: extraDriverIds,
      excludedFleetOwnerIds: extraFleetIds
    });

    if (!result.success) {
      return setManualAction(result.error);
    }

    const { closestMatch, distanceKm, estimatedPickupTime, matchTier } = result;

    // Duplicate prevention: do not create a second active offer for the same fleet
    const existingOffer = await prisma.loadOffer.findFirst({
      where: {
        booking_id: bookingId,
        fleet_owner_id: closestMatch.fleetOwnerId,
        status: { in: ['PENDING', 'ACCEPTED_BY_FLEET', 'ACCEPTED'] }
      }
    });

    if (existingOffer) {
      return { success: true, duplicatePrevented: true, offerId: existingOffer.id };
    }

    const newOffer = await prisma.$transaction(async (tx) => {
      const offer = await tx.loadOffer.create({
        data: {
          booking_id: bookingId,
          fleet_owner_id: closestMatch.fleetOwnerId,
          driver_id: closestMatch.driver.id,
          status: 'PENDING',
          distance_km: distanceKm,
          estimated_pickup_time: estimatedPickupTime
        }
      });

      await tx.booking.update({
        where: { id: bookingId },
        data: {
          status: 'TRANSPORTER_ASSIGNMENT',
          estimated_pickup_time: estimatedPickupTime,
          estimated_distance: distanceKm
        }
      });

      await tx.trackingHistory.create({
        data: {
          booking_id: bookingId,
          status: 'TRANSPORTER_ASSIGNMENT',
          remarks: `Fallback successful. Dispatched assignment to next closest eligible Fleet Owner (${matchTier} radius, ${distanceKm} km). ETA: ${estimatedPickupTime.toLocaleString()}.`,
          updated_by: 'SYSTEM'
        }
      });

      return offer;
    });

    await createInAppNotification({
      recipientId: closestMatch.fleetOwner?.user?.id,
      recipientEmail: closestMatch.fleetOwner?.user?.email,
      recipientPhone: closestMatch.fleetOwner?.user?.phone,
      title: `New Load Request — ${booking.cargo_name || 'Cargo Shipment'}`,
      content: `Booking from ${booking.pickup_address} to ${booking.delivery_address} (${distanceKm} km from your location) has been assigned to your Fleet Requests.`
    });

    if (io) {
      io.emit(`load_dispatched_${closestMatch.fleetOwnerId}`, { bookingId, offerId: newOffer.id });
      io.emit(`booking_status_updated_${bookingId}`, { status: 'TRANSPORTER_ASSIGNMENT', estimatedPickupTime, distanceKm });
    }

    console.log(`[MatchingService] Fallback successfully dispatched Load ${bookingId} to Fleet Owner ${closestMatch.fleetOwnerId}.`);
    return {
      success: true,
      offerId: newOffer.id,
      fleetOwnerId: closestMatch.fleetOwnerId,
      distanceKm
    };
  } catch (error) {
    console.error('[MatchingService] Error in fallbackMatching:', error);
    return { success: false, message: error.message };
  }
}

module.exports = {
  calculateETAAndPreparePayment,
  dispatchLoad,
  fallbackMatching,
  findClosestEligibleTransporter,
  calculateDistance,
  isDateExpired,
  isCapacitySufficient,
  isVehicleTypeMatching,
  getMatchRadiusConfig,
  createInAppNotification
};
