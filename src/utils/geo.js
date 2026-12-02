/**
 * Server-side Geospatial & Geofence Verification Utilities
 * All distance calculations and GPS verification statuses are computed exclusively on the backend.
 */

const { GPS_VERIFICATION_STATUSES } = require('../constants/statuses');

const EARTH_RADIUS_METERS = 6371000;
const DEFAULT_GEOFENCE_RADIUS_METERS = 100;
const POOR_GPS_ACCURACY_THRESHOLD_METERS = 150;

const toRadians = (degrees) => (degrees * Math.PI) / 180;

/**
 * Validates latitude, longitude, and optional accuracy.
 */
const validateCoordinates = (latitude, longitude, accuracy = null) => {
  const lat = Number(latitude);
  const lng = Number(longitude);

  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    return { valid: false, message: 'Valid numeric latitude and longitude are required.' };
  }
  if (lat < -90 || lat > 90) {
    return { valid: false, message: 'Latitude must be between -90 and 90 degrees.' };
  }
  if (lng < -180 || lng > 180) {
    return { valid: false, message: 'Longitude must be between -180 and 180 degrees.' };
  }

  let parsedAccuracy = null;
  if (accuracy !== null && accuracy !== undefined && accuracy !== '') {
    parsedAccuracy = Number(accuracy);
    if (!Number.isFinite(parsedAccuracy) || parsedAccuracy < 0) {
      return { valid: false, message: 'GPS accuracy must be a non-negative number in meters.' };
    }
    parsedAccuracy = Math.round(parsedAccuracy);
  }

  return {
    valid: true,
    latitude: Number(lat.toFixed(7)),
    longitude: Number(lng.toFixed(7)),
    accuracy: parsedAccuracy,
  };
};

/**
 * Calculates great-circle distance in meters using the Haversine formula.
 */
const calculateHaversineDistanceMeters = (lat1, lon1, lat2, lon2) => {
  const dLat = toRadians(lat2 - lat1);
  const dLon = toRadians(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRadians(lat1)) *
      Math.cos(toRadians(lat2)) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(EARTH_RADIUS_METERS * c);
};

/**
 * Checks whether a property has valid configured GPS coordinates.
 */
const hasValidPropertyCoordinates = (property) => {
  const coords = property?.location?.coordinates;
  if (!coords) return false;
  return (
    typeof coords.latitude === 'number' &&
    typeof coords.longitude === 'number' &&
    Number.isFinite(coords.latitude) &&
    Number.isFinite(coords.longitude)
  );
};

/**
 * Computes distance, geofenceStatus, and verificationStatus exclusively on backend.
 */
const evaluateGpsVerification = ({
  latitude,
  longitude,
  accuracy = null,
  property,
  poorAccuracyThreshold = POOR_GPS_ACCURACY_THRESHOLD_METERS,
}) => {
  const configuredRadius =
    Number(property?.location?.geofenceRadiusMeters) > 0
      ? Number(property.location.geofenceRadiusMeters)
      : DEFAULT_GEOFENCE_RADIUS_METERS;

  if (!hasValidPropertyCoordinates(property)) {
    return {
      distanceFromProperty: null,
      geofenceRadiusUsed: configuredRadius,
      geofenceStatus: 'NOT_CONFIGURED',
      verificationStatus: GPS_VERIFICATION_STATUSES.PROPERTY_NOT_CONFIGURED,
    };
  }

  const propLat = property.location.coordinates.latitude;
  const propLng = property.location.coordinates.longitude;
  const distanceFromProperty = calculateHaversineDistanceMeters(latitude, longitude, propLat, propLng);
  const isInside = distanceFromProperty <= configuredRadius;
  const geofenceStatus = isInside ? 'INSIDE' : 'OUTSIDE';

  if (accuracy !== null && accuracy > poorAccuracyThreshold) {
    return {
      distanceFromProperty,
      geofenceRadiusUsed: configuredRadius,
      geofenceStatus,
      verificationStatus: GPS_VERIFICATION_STATUSES.POOR_ACCURACY,
    };
  }

  return {
    distanceFromProperty,
    geofenceRadiusUsed: configuredRadius,
    geofenceStatus,
    verificationStatus: isInside
      ? GPS_VERIFICATION_STATUSES.VERIFIED
      : GPS_VERIFICATION_STATUSES.OUTSIDE_PROPERTY,
  };
};

module.exports = {
  DEFAULT_GEOFENCE_RADIUS_METERS,
  POOR_GPS_ACCURACY_THRESHOLD_METERS,
  validateCoordinates,
  calculateHaversineDistanceMeters,
  hasValidPropertyCoordinates,
  evaluateGpsVerification,
};
