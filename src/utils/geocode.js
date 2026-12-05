/**
 * Lightweight geocoding helper using OpenStreetMap Nominatim.
 * Safely resolves text addresses to GPS coordinates when frontend coordinates are absent.
 * Never throws; returns null on failure or timeout.
 */

async function geocodeAddress(address, timeoutMs = 4000) {
  if (!address || typeof address !== 'string' || address.trim().length < 3) {
    return null;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const url = `https://nominatim.openstreetmap.org/search?format=json&limit=1&q=${encodeURIComponent(address.trim())}`;
    const response = await fetch(url, {
      headers: {
        'User-Agent': 'LoadAfrica-Logistics/1.0',
        Accept: 'application/json'
      },
      signal: controller.signal
    });

    if (!response.ok) return null;
    const data = await response.json();
    if (Array.isArray(data) && data.length > 0) {
      const lat = parseFloat(data[0].lat);
      const lng = parseFloat(data[0].lon);
      if (Number.isFinite(lat) && Number.isFinite(lng)) {
        return { lat, lng, displayName: data[0].display_name || address.trim() };
      }
    }
    return null;
  } catch (err) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { geocodeAddress };
