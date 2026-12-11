# Friend Tracker (Vercel)

Live location sharing between friends on an OpenStreetMap map.
Frontend: `public/index.html`. Backend: `api/index.js` (Express on Vercel Functions) with Neon Postgres.

## Deploy
1. Import this GitHub repo at vercel.com/new.
2. In the project: Storage → add a Neon Postgres database (sets `DATABASE_URL`).
3. Settings → Environment Variables → add `JWT_SECRET` (long random string).
4. Redeploy. Tables are created automatically on first request.

## Local dev
`npm install`, then `npx vercel link`, `npx vercel env pull .env.local`, `npx vercel dev`.
