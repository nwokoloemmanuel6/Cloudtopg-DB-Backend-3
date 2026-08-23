import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import compression from 'compression';
import morgan from 'morgan';
import cookieParser from 'cookie-parser';
import rateLimit from 'express-rate-limit';
import { config } from './config';
import routes from './routes';
import { ErrorHandler } from './middleware/errorHandler';

const PAYSTACK_WEBHOOK_PATH = '/api/v1/subscriptions/webhook/paystack';

function isPaystackWebhook(req: express.Request): boolean {
  return req.originalUrl.split('?')[0] === PAYSTACK_WEBHOOK_PATH;
}

export const createApp = (): express.Application => {
  const app = express();

  // Security middleware
  app.use(helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        scriptSrc: ["'self'"],
        imgSrc: ["'self'", "data:", "https:"],
      },
    },
    crossOriginEmbedderPolicy: false,
  }));

  // CORS configuration
  app.use(cors({
    origin: config.cors.origin,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
  }));

  // Rate limiting
  const limiter = rateLimit({
    windowMs: config.rateLimit.windowMs,
    max: config.rateLimit.maxRequests,
    message: {
      success: false,
      message: 'Too many requests from this IP, please try again later.',
    },
    standardHeaders: true,
    legacyHeaders: false,
    // Paystack controls webhook retry timing. Application rate limiting must
    // not turn a valid retry into a 429 before signature verification.
    skip: isPaystackWebhook,
  });
  app.use('/api/', limiter);

  // Paystack webhook requires the exact raw request bytes for HMAC-SHA512
  // signature verification. Mount express.raw for the exact webhook path
  // BEFORE the global express.json parser so the raw Buffer is preserved.
  app.use(PAYSTACK_WEBHOOK_PATH, express.raw({ type: 'application/json', limit: '1mb' }));

  // Body parsing middleware — skip JSON parsing for the webhook path so the
  // raw Buffer captured above is not overwritten. Other routes are unaffected.
  app.use((req, res, next) => {
    if (isPaystackWebhook(req)) {
      return next();
    }
    express.json({ limit: '10mb' })(req, res, next);
  });
  app.use(express.urlencoded({ extended: true, limit: '10mb' }));
  app.use(cookieParser());

  // Compression middleware
  app.use(compression());

  // Logging middleware
  if (config.nodeEnv !== 'test') {
    app.use(morgan('combined'));
  }

  // Request ID middleware (for tracing)
  app.use((req: express.Request, res: express.Response, next: express.NextFunction) => {
    (req as any).id = Math.random().toString(36).substr(2, 9);
    res.setHeader('X-Request-ID', (req as any).id);
    next();
  });

  // API routes
  app.use('/api/v1', routes);

  // Root endpoint
  app.get('/', (req: express.Request, res: express.Response) => {
    res.json({
      success: true,
      message: 'Educational Management System API',
      version: '1.0.0',
      endpoints: {
        health: '/api/v1/health',
        auth: '/api/v1/auth',
        version: '/api/v1/version'
      }
    });
  });

  // Error handling middleware (must be last)
  app.use(ErrorHandler.handleNotFound);
  app.use(ErrorHandler.handleError);

  return app;
};
