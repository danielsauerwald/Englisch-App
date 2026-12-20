/**
 * Vercel Node.js Serverless Function: GET /api/version
 */

export async function GET(): Promise<Response> {
  return new Response(
    JSON.stringify({
      version: '1.1.0',
      buildTime: new Date().toISOString(),
      name: 'DriveEnglish Car Mode',
    }),
    {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'X-DriveEnglish-Backend': 'vercel-node',
      },
    }
  );
}
