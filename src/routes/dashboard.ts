import { Router } from 'express';
import path from 'path';
import fs from 'fs';

const router = Router();
const DASHBOARD_DIR = path.resolve(process.cwd(), 'dashboard');

router.use('/', (req, res, next) => {
  let file = req.path === '/' ? 'index.html' : req.path.replace(/^\//, '');
  if (!file.includes('.')) file += '.html';
  const filePath = path.join(DASHBOARD_DIR, file);
  if (fs.existsSync(filePath)) return res.sendFile(filePath);
  next();
});

export default router;
