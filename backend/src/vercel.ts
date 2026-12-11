import type { IncomingMessage, ServerResponse } from 'http';
import app from './index.js';
import { connectDB } from './config/db.js';

/**
 * Vercel Serverless handler entrypoint.
 * Ensures MongoDB is connected before handing incoming /api/* requests to Express.
 */
export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    await connectDB();
  } catch (err: any) {
    const statusCode = typeof err?.statusCode === 'number' ? err.statusCode : 500;
    const origin = req.headers?.origin;
    res.statusCode = statusCode;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    if (origin) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
    } else {
      res.setHeader('Access-Control-Allow-Origin', '*');
    }
    res.end(
      JSON.stringify({
        error: err?.message || 'Database initialization failed for serverless runtime.',
      })
    );
    return;
  }

  // Express Application is callable as (req, res)
  (app as unknown as (req: IncomingMessage, res: ServerResponse) => void)(req, res);
}
