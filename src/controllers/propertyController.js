const Property = require('../models/Property');
const Booking = require('../models/Booking');
const SiteVisit = require('../models/SiteVisit');
const { PROPERTY_AVAILABILITY, AUDIT_ACTIONS } = require('../constants/statuses');
const { logAudit } = require('../services/auditService');
const { validateCoordinates, DEFAULT_GEOFENCE_RADIUS_METERS } = require('../utils/geo');
const { isPropertyGpsConfigRole } = require('../utils/dataScope');

// Helper to generate unique property code
// Helper to generate collision-proof property code
const generatePropertyCode = async (organizationId, type) => {
  const prefix = type === 'Residential Plot' ? 'EF-PLT-' : 'EF-PROP-';
  const latest = await Property.findOne({
    organizationId,
    propertyCode: new RegExp(`^${prefix}\\d+$`),
  })
    .sort({ propertyCode: -1 })
    .select('propertyCode')
    .lean();

  let nextSeq = 1;
  if (latest && latest.propertyCode) {
    const parts = latest.propertyCode.split('-');
    const currentSeq = parseInt(parts[parts.length - 1], 10);
    if (!isNaN(currentSeq)) {
      nextSeq = currentSeq + 1;
    }
  }

  let candidate = `${prefix}${String(nextSeq).padStart(4, '0')}`;
  while (await Property.exists({ organizationId, propertyCode: candidate })) {
    nextSeq += 1;
    candidate = `${prefix}${String(nextSeq).padStart(4, '0')}`;
  }

  return candidate;
};

// 1. Get properties (with filters, search, pagination)
const getProperties = async (req, res, next) => {
  try {
    const {
      page = 1,
      limit = 20,
      search = '',
      propertyType = '',
      status = '',
      city = '',
      minPrice = '',
      maxPrice = '',
      sortBy = 'createdAt',
      sortOrder = 'desc',
    } = req.query;

    const query = { organizationId: req.organizationId };

    if (propertyType) query.propertyType = propertyType;
    if (status) query.status = status;
    if (city) query['location.city'] = new RegExp(city, 'i');

    if (minPrice || maxPrice) {
      query['pricing.basePrice'] = {};
      if (minPrice) query['pricing.basePrice'].$gte = Number(minPrice);
      if (maxPrice) query['pricing.basePrice'].$lte = Number(maxPrice);
    }

    if (search) {
      const regex = new RegExp(search, 'i');
      query.$or = [
        { title: regex },
        { unitNumber: regex },
        { propertyCode: regex },
        { projectName: regex },
        { 'location.locality': regex },
        { 'location.city': regex },
      ];
    }

    const pageNum = parseInt(page, 10) || 1;
    const limitNum = Math.min(parseInt(limit, 10) || 20, 100);
    const skip = (pageNum - 1) * limitNum;

    const [properties, total] = await Promise.all([
      Property.find(query)
        .populate('assignedTo', 'firstName lastName email department')
        .sort({ [sortBy]: sortOrder === 'asc' ? 1 : -1 })
        .skip(skip)
        .limit(limitNum)
        .lean(),
      Property.countDocuments(query),
    ]);

    return res.json({
      success: true,
      data: properties,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        totalPages: Math.ceil(total / limitNum),
      },
    });
  } catch (err) {
    next(err);
  }
};

// 2. Get property by ID
const getPropertyById = async (req, res, next) => {
  try {
    const property = await Property.findOne({
      _id: req.params.id,
      organizationId: req.organizationId,
    })
      .populate('assignedTo', 'firstName lastName email phone')
      .populate('statusHistory.changedBy', 'firstName lastName')
      .populate('activeBookingId')
      .lean();

    if (!property) {
      return res.status(404).json({ success: false, message: 'Property not found' });
    }

    // Fetch recent visits for this property
    const recentVisits = await SiteVisit.find({ propertyId: property._id })
      .populate('assignedTo', 'firstName lastName')
      .sort({ scheduledTime: -1 })
      .limit(5)
      .lean();

    return res.json({
      success: true,
      data: {
        ...property,
        recentVisits,
      },
    });
  } catch (err) {
    next(err);
  }
};

// 3. Create property
const createProperty = async (req, res, next) => {
  try {
    const {
      title,
      propertyType,
      listingType,
      unitNumber,
      projectName,
      location,
      area,
      facing,
      pricing,
      description,
      amenities,
      images,
      sellerDetails,
      assignedTo,
    } = req.body;

    if (!title || !propertyType || !unitNumber || !pricing?.basePrice || !area?.value) {
      return res.status(400).json({
        success: false,
        message: 'Title, property type, unit number, area value, and base price are required.',
      });
    }

    // Check duplicate unit in the same project
    const existing = await Property.findOne({
      organizationId: req.organizationId,
      unitNumber: unitNumber.trim(),
      projectName: projectName ? projectName.trim() : '',
    });

    if (existing) {
      return res.status(409).json({
        success: false,
        message: `Unit/Plot #${unitNumber} already exists in project "${projectName || 'Default'}".`,
      });
    }

    const propertyCode = await generatePropertyCode(req.organizationId, propertyType);

    // Calculate rate per unit area
    const calculatedRate = area?.value > 0 ? Math.round(pricing.basePrice / area.value) : 0;

    const property = await Property.create({
      organizationId: req.organizationId,
      propertyCode,
      title: title.trim(),
      propertyType,
      listingType: listingType || 'Sale',
      unitNumber: unitNumber.trim(),
      projectName: projectName ? projectName.trim() : '',
      location: location || {},
      area: area || { value: 1000, unit: 'sq.ft' },
      facing: facing || 'East',
      pricing: {
        basePrice: pricing.basePrice,
        ratePerUnitArea: pricing.ratePerUnitArea || calculatedRate,
        bookingTokenAmount: pricing.bookingTokenAmount || 50000,
      },
      description: description || '',
      amenities: amenities || [],
      images: images || [],
      sellerDetails: sellerDetails || {},
      assignedTo: assignedTo || null,
      status: PROPERTY_AVAILABILITY.AVAILABLE,
      statusHistory: [
        {
          newStatus: PROPERTY_AVAILABILITY.AVAILABLE,
          reason: 'Property added to inventory',
          changedBy: req.user._id,
        },
      ],
    });

    await logAudit({
      organizationId: req.organizationId,
      action: AUDIT_ACTIONS.PROPERTY_CREATED,
      performedBy: req.user._id,
      performedByName: `${req.user.firstName} ${req.user.lastName}`,
      entityType: 'Property',
      entityId: property._id,
      details: { propertyCode: property.propertyCode, unitNumber: property.unitNumber, price: property.pricing.basePrice },
      req,
    });

    return res.status(201).json({
      success: true,
      message: 'Property successfully added to inventory',
      data: property,
    });
  } catch (err) {
    next(err);
  }
};

// 4. Update property
const updateProperty = async (req, res, next) => {
  try {
    const property = await Property.findOne({
      _id: req.params.id,
      organizationId: req.organizationId,
    });

    if (!property) {
      return res.status(404).json({ success: false, message: 'Property not found' });
    }

    const {
      title,
      propertyType,
      listingType,
      unitNumber,
      projectName,
      location,
      area,
      facing,
      pricing,
      description,
      amenities,
      images,
      sellerDetails,
      assignedTo,
      status,
      statusChangeReason,
    } = req.body;

    // Status transition tracking
    if (status && status !== property.status) {
      // Prevent manually setting to Available if there is an active confirmed booking
      if (status === PROPERTY_AVAILABILITY.AVAILABLE && property.activeBookingId) {
        const activeBooking = await Booking.findById(property.activeBookingId);
        if (activeBooking && ['Confirmed', 'Pending Approval'].includes(activeBooking.status)) {
          return res.status(400).json({
            success: false,
            message: `Cannot mark property as Available: It is currently linked to an active booking (${activeBooking.bookingReference}). Cancel or release the booking first.`,
          });
        }
      }

      property.statusHistory.push({
        previousStatus: property.status,
        newStatus: status,
        reason: statusChangeReason || 'Status update',
        changedBy: req.user._id,
      });

      property.status = status;
    }

    if (title) property.title = title.trim();
    if (propertyType) property.propertyType = propertyType;
    if (listingType) property.listingType = listingType;
    if (unitNumber) property.unitNumber = unitNumber.trim();
    if (projectName !== undefined) property.projectName = projectName.trim();
    if (location) {
      const prevCoords = {
        latitude: property.location?.coordinates?.latitude ?? null,
        longitude: property.location?.coordinates?.longitude ?? null,
      };
      const incomingCoords = location.coordinates;
      const mergedLocation = {
        ...(property.location?.toObject ? property.location.toObject() : property.location),
        ...location,
        coordinates: incomingCoords
          ? {
              latitude: incomingCoords.latitude !== undefined ? incomingCoords.latitude : prevCoords.latitude,
              longitude: incomingCoords.longitude !== undefined ? incomingCoords.longitude : prevCoords.longitude,
            }
          : prevCoords,
      };
      if (
        incomingCoords &&
        incomingCoords.latitude != null &&
        incomingCoords.longitude != null &&
        (incomingCoords.latitude !== prevCoords.latitude || incomingCoords.longitude !== prevCoords.longitude)
      ) {
        const coordCheck = validateCoordinates(incomingCoords.latitude, incomingCoords.longitude);
        if (!coordCheck.valid) {
          return res.status(400).json({ success: false, message: coordCheck.message });
        }
        mergedLocation.coordinates = { latitude: coordCheck.latitude, longitude: coordCheck.longitude };
        mergedLocation.gpsConfiguredAt = new Date();
        mergedLocation.gpsConfiguredBy = req.user._id;
        mergedLocation.gpsHistory = [
          ...(property.location?.gpsHistory || []),
          {
            previousCoordinates: prevCoords,
            newCoordinates: { latitude: coordCheck.latitude, longitude: coordCheck.longitude },
            geofenceRadiusMeters:
              mergedLocation.geofenceRadiusMeters || DEFAULT_GEOFENCE_RADIUS_METERS,
            reason: 'Updated via property edit',
            changedBy: req.user._id,
            changedByName: `${req.user.firstName} ${req.user.lastName}`.trim(),
            timestamp: new Date(),
          },
        ];
      }
      property.location = mergedLocation;
    }
    if (area) property.area = { ...property.area, ...area };
    if (facing) property.facing = facing;
    if (pricing) property.pricing = { ...property.pricing, ...pricing };
    if (description !== undefined) property.description = description;
    if (amenities) property.amenities = amenities;
    if (images) property.images = images;
    if (sellerDetails) property.sellerDetails = sellerDetails;
    if (assignedTo !== undefined) property.assignedTo = assignedTo;

    await property.save();

    await logAudit({
      organizationId: req.organizationId,
      action: AUDIT_ACTIONS.PROPERTY_UPDATED,
      performedBy: req.user._id,
      performedByName: `${req.user.firstName} ${req.user.lastName}`,
      entityType: 'Property',
      entityId: property._id,
      details: { updates: req.body },
      req,
    });

    return res.json({
      success: true,
      message: 'Property updated successfully',
      data: property,
    });
  } catch (err) {
    next(err);
  }
};

// 5. Delete property
const deleteProperty = async (req, res, next) => {
  try {
    const property = await Property.findOne({
      _id: req.params.id,
      organizationId: req.organizationId,
    });

    if (!property) {
      return res.status(404).json({ success: false, message: 'Property not found' });
    }

    if (property.status === PROPERTY_AVAILABILITY.SOLD || property.status === PROPERTY_AVAILABILITY.RESERVED) {
      return res.status(400).json({
        success: false,
        message: 'Cannot delete a reserved or sold property. Set status to Inactive instead to preserve audit history.',
      });
    }

    await Property.findByIdAndDelete(property._id);

    return res.json({
      success: true,
      message: 'Property removed successfully',
    });
  } catch (err) {
    next(err);
  }
};

// 6. Configure or update Property GPS location & geofence radius with audit history
const configurePropertyGps = async (req, res, next) => {
  try {
    if (!isPropertyGpsConfigRole(req.user)) {
      return res.status(403).json({
        success: false,
        message: 'Forbidden: You are not authorized to configure property GPS coordinates.',
      });
    }

    const property = await Property.findOne({
      _id: req.params.id,
      organizationId: req.organizationId,
    });

    if (!property) {
      return res.status(404).json({ success: false, message: 'Property not found' });
    }

    const {
      latitude,
      longitude,
      geofenceRadiusMeters,
      address,
      locality,
      city,
      state,
      landmark,
      reason = 'Property GPS coordinates configured',
    } = req.body;

    const coordCheck = validateCoordinates(latitude, longitude);
    if (!coordCheck.valid) {
      return res.status(400).json({ success: false, message: coordCheck.message });
    }

    let radius = property.location?.geofenceRadiusMeters || DEFAULT_GEOFENCE_RADIUS_METERS;
    if (geofenceRadiusMeters !== undefined && geofenceRadiusMeters !== null) {
      const parsedRadius = Number(geofenceRadiusMeters);
      if (!Number.isFinite(parsedRadius) || parsedRadius < 10 || parsedRadius > 5000) {
        return res.status(400).json({
          success: false,
          message: 'Geofence radius must be between 10 and 5000 meters.',
        });
      }
      radius = Math.round(parsedRadius);
    }

    const prevCoords = {
      latitude: property.location?.coordinates?.latitude ?? null,
      longitude: property.location?.coordinates?.longitude ?? null,
    };

    const now = new Date();
    const actorName = `${req.user.firstName} ${req.user.lastName}`.trim();

    if (!property.location) property.location = {};
    property.location.coordinates = {
      latitude: coordCheck.latitude,
      longitude: coordCheck.longitude,
    };
    property.location.geofenceRadiusMeters = radius;
    property.location.gpsConfiguredAt = now;
    property.location.gpsConfiguredBy = req.user._id;

    // Only update optional location text fields if explicitly provided as non-empty
    if (address !== undefined && address !== '') property.location.address = String(address).trim();
    if (locality !== undefined && locality !== '') property.location.locality = String(locality).trim();
    if (city !== undefined && city !== '') property.location.city = String(city).trim();
    if (state !== undefined && state !== '') property.location.state = String(state).trim();
    if (landmark !== undefined && landmark !== '') property.location.landmark = String(landmark).trim();

    property.location.gpsHistory.push({
      previousCoordinates: prevCoords,
      newCoordinates: {
        latitude: coordCheck.latitude,
        longitude: coordCheck.longitude,
      },
      geofenceRadiusMeters: radius,
      reason: String(reason || 'Property GPS coordinates configured').trim(),
      changedBy: req.user._id,
      changedByName: actorName,
      timestamp: now,
    });

    await property.save();

    await logAudit({
      organizationId: req.organizationId,
      action: AUDIT_ACTIONS.PROPERTY_GPS_UPDATED,
      performedBy: req.user._id,
      performedByName: actorName,
      entityType: 'Property',
      entityId: property._id,
      details: {
        propertyCode: property.propertyCode,
        previousCoordinates: prevCoords,
        newCoordinates: property.location.coordinates,
        geofenceRadiusMeters: radius,
        reason,
      },
      req,
    });

    return res.json({
      success: true,
      message: 'Property GPS location updated successfully',
      data: property,
    });
  } catch (err) {
    next(err);
  }
};

module.exports = {
  getProperties,
  getPropertyById,
  createProperty,
  updateProperty,
  deleteProperty,
  configurePropertyGps,
};
