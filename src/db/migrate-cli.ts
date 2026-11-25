import { migrate } from './migrate';
import { pool } from './pool';

migrate()
  .then(() => pool.end())
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
