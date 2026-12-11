import mongoose from 'mongoose';
import { ENV, isServerlessRuntime } from './env.js';

let mongodInstance: { getUri(): string; stop(): Promise<unknown> } | null = null;
let connectPromise: Promise<string> | null = null;

export class DatabaseConfigError extends Error {
  statusCode: number;

  constructor(message: string) {
    super(message);
    this.name = 'DatabaseConfigError';
    this.statusCode = 503;
  }
}

function isLocalhostMongoUri(uri: string): boolean {
  return /^mongodb(\+srv)?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0)(:|\/|$)/i.test(uri.trim());
}

export async function connectDB(): Promise<string> {
  if (mongoose.connection.readyState === 1) {
    return mongoose.connection.host || 'active-connection';
  }

  if (connectPromise) {
    return connectPromise;
  }

  connectPromise = (async () => {
    let uri = (process.env.MONGO_URI ?? ENV.MONGO_URI ?? '').trim();

    if (uri && !(isServerlessRuntime() && isLocalhostMongoUri(uri))) {
      try {
        console.log(`[DB] Attempting connection to configured MongoDB`);
        await mongoose.connect(uri, { serverSelectionTimeoutMS: 5000 });
        console.log('[DB] Successfully connected to external MongoDB');
        return uri;
      } catch (err: any) {
        if (isServerlessRuntime()) {
          throw new DatabaseConfigError(
            `Failed to connect to external MongoDB (${err.message}). Verify MONGO_URI and network access (e.g., MongoDB Atlas IP allowlist) in your deployment environment variables.`
          );
        }
        console.warn(
          `[DB] External MongoDB connection failed (${err.message}). Falling back to MongoMemoryServer...`
        );
      }
    }

    if (isServerlessRuntime()) {
      throw new DatabaseConfigError(
        'Database not configured for serverless deployment. Set a valid MONGO_URI (e.g., MongoDB Atlas connection string) in your Vercel Environment Variables, or point VITE_API_URL to a separate backend server.'
      );
    }

    // Fallback to in-memory MongoDB for seamless zero-setup local development
    try {
      console.log('[DB] Initializing local MongoMemoryServer instance...');
      const { MongoMemoryServer } = await import('mongodb-memory-server');
      const instance = await MongoMemoryServer.create();
      mongodInstance = instance;
      uri = instance.getUri();
      await mongoose.connect(uri);
      console.log(`[DB] Successfully connected to MongoMemoryServer at ${uri}`);
      return uri;
    } catch (err: any) {
      console.error('[DB] Failed to initialize MongoMemoryServer:', err);
      throw err;
    }
  })();

  try {
    return await connectPromise;
  } catch (err) {
    connectPromise = null;
    throw err;
  }
}

export async function disconnectDB(): Promise<void> {
  connectPromise = null;
  await mongoose.disconnect();
  if (mongodInstance) {
    await mongodInstance.stop();
    mongodInstance = null;
  }
}
