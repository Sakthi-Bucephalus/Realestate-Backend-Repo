const SupportTicket = require('../../models/SupportTicket');
const Organization = require('../../models/Organization');
const SuperAdminAuditLog = require('../../models/SuperAdminAuditLog');

const getTickets = async (req, res, next) => {
  try {
    const {
      page = 1,
      limit = 10,
      status = '',
      priority = '',
      category = '',
      search = '',
    } = req.query;

    const pageNum = parseInt(page, 10) || 1;
    const limitNum = Math.min(parseInt(limit, 10) || 10, 100);
    const skip = (pageNum - 1) * limitNum;

    const query = {};
    if (status) query.status = status;
    if (priority) query.priority = priority;
    if (category) query.category = category;

    if (search) {
      const matchingOrgs = await Organization.find({
        name: new RegExp(search, 'i'),
      }).select('_id');
      const orgIds = matchingOrgs.map((o) => o._id);

      query.$or = [
        { ticketCode: new RegExp(search, 'i') },
        { subject: new RegExp(search, 'i') },
        { organizationId: { $in: orgIds } },
      ];
    }

    const total = await SupportTicket.countDocuments(query);
    const tickets = await SupportTicket.find(query)
      .populate('organizationId', 'name legalName email phone')
      .populate('ownerId', 'firstName lastName email phone')
      .populate('resolvedBy', 'fullName email')
      .sort({ updatedAt: -1 })
      .skip(skip)
      .limit(limitNum)
      .lean();

    return res.json({
      success: true,
      data: tickets,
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

const getTicketById = async (req, res, next) => {
  try {
    const ticketId = req.params.id;
    const ticket = await SupportTicket.findById(ticketId)
      .populate('organizationId', 'name legalName email phone')
      .populate('ownerId', 'firstName lastName email phone')
      .populate('resolvedBy', 'fullName email')
      .lean();

    if (!ticket) {
      return res.status(404).json({ success: false, message: 'Ticket not found' });
    }

    return res.json({
      success: true,
      data: ticket,
    });
  } catch (err) {
    next(err);
  }
};

const replyToTicket = async (req, res, next) => {
  try {
    const ticketId = req.params.id;
    const { message, status } = req.body;

    if (!message || message.trim() === '') {
      return res.status(400).json({ success: false, message: 'Message content is required.' });
    }

    const ticket = await SupportTicket.findById(ticketId);
    if (!ticket) {
      return res.status(404).json({ success: false, message: 'Ticket not found' });
    }

    ticket.messages.push({
      senderType: 'superadmin',
      senderId: req.superAdmin._id,
      senderName: req.superAdmin.fullName,
      message: message.trim(),
      createdAt: new Date(),
    });

    if (status && ['open', 'in_progress', 'resolved', 'closed'].includes(status)) {
      ticket.status = status;
      if (status === 'resolved') {
        ticket.resolvedAt = new Date();
        ticket.resolvedBy = req.superAdmin._id;
      } else if (status === 'closed') {
        ticket.closedAt = new Date();
      }
    } else if (ticket.status === 'open') {
      ticket.status = 'in_progress';
    }

    await ticket.save();

    return res.json({
      success: true,
      message: 'Reply sent successfully',
      data: ticket,
    });
  } catch (err) {
    next(err);
  }
};

const updateTicketStatus = async (req, res, next) => {
  try {
    const ticketId = req.params.id;
    const { status } = req.body;

    if (!status || !['open', 'in_progress', 'resolved', 'closed'].includes(status)) {
      return res.status(400).json({ success: false, message: 'Valid status is required.' });
    }

    const ticket = await SupportTicket.findById(ticketId);
    if (!ticket) {
      return res.status(404).json({ success: false, message: 'Ticket not found' });
    }

    ticket.status = status;
    if (status === 'resolved') {
      ticket.resolvedAt = new Date();
      ticket.resolvedBy = req.superAdmin._id;
    } else if (status === 'closed') {
      ticket.closedAt = new Date();
    }

    await ticket.save();

    return res.json({
      success: true,
      message: `Ticket status updated to ${status}.`,
      data: ticket,
    });
  } catch (err) {
    next(err);
  }
};

module.exports = {
  getTickets,
  getTicketById,
  replyToTicket,
  updateTicketStatus,
};
