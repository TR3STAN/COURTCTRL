# COURTCTRL Node + Vite

This is a standalone Node.js version of COURTCTRL in a separate folder. It keeps the tournament features and MySQL schema while removing the legacy PHP source and `.php` URL suffixes. Express serves the application pages, EJS renders them, and Vite bundles the existing CSS and browser JavaScript.

## Requirements

- Node.js 20.19 or newer, or Node.js 22.12 or newer
- MySQL with the existing `pickleball_tournament` database and schema

## Setup

1. Copy `.env.example` to `.env` and enter the MySQL credentials if they differ from the defaults.
2. Run `npm install`.
3. Run `npm run dev` for development. The Node app uses port 3001 and Vite uses port 5173.
4. Open `http://localhost:3001`.

For a production-style run, use `npm start`. The prestart step builds Vite assets into `assets/build` before Express starts.

## Database

The default connection targets `127.0.0.1:3306`, database `pickleball_tournament`, user `root`, with no password. Override these values in `.env` as needed. This app uses the existing database; it does not create or reset tournament data.
