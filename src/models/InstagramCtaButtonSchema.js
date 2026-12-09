const mongoose = require('mongoose');

const InstagramCtaButtonSchema = new mongoose.Schema(
  {
    label: {
      type: String,
      required: true,
      trim: true,
      maxlength: 80,
    },
    url: {
      type: String,
      required: true,
      trim: true,
      maxlength: 2048,
    },
    type: {
      type: String,
      enum: ['web_url', 'postback', 'phone', 'link'],
      default: 'web_url',
    },
    order: {
      type: Number,
      default: 0,
      min: 0,
    },
    enabled: {
      type: Boolean,
      default: true,
    },
    selectedForDelivery: {
      type: Boolean,
      default: true,
    },
  },
  { _id: true }
);

module.exports = InstagramCtaButtonSchema;
