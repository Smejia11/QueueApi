import Joi from 'joi';

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

export const createTaskSchema = Joi.object({
  queue: Joi.string().trim().required(),
  taskName: Joi.string().trim().min(1).max(100).required(),
  // Keys starting with "_" are reserved for server metadata.
  data: Joi.object()
    .pattern(/^[^_]/, Joi.any())
    .required()
    .messages({ 'object.unknown': '"{{#label}}" uses a reserved key: keys cannot start with "_"' }),
  options: Joi.object({
    delay: Joi.number().integer().min(0).max(SEVEN_DAYS_MS),
    priority: Joi.number().integer().min(1).max(2_097_152),
  }),
});

export const taskParamsSchema = Joi.object({
  id: Joi.string().max(100).required(),
  queue: Joi.string().trim().required(),
  taskName: Joi.string().trim().required(),
});
