-- Notifications the admin sends to everyone from the admin panel
-- (controllers/admin/notificationController.js). The table is also created
-- automatically on first use, so running this file is optional.
CREATE TABLE IF NOT EXISTS broadcast_notifications (
  id CHAR(36) NOT NULL PRIMARY KEY,
  title VARCHAR(120) NOT NULL,
  body VARCHAR(1000) NOT NULL,
  link VARCHAR(500) NULL,
  audience ENUM('ALL','HOSTS','CUSTOMERS') NOT NULL DEFAULT 'ALL',
  deviceCount INT NOT NULL DEFAULT 0,
  successCount INT NOT NULL DEFAULT 0,
  failureCount INT NOT NULL DEFAULT 0,
  sentBy VARCHAR(191) NULL,
  createdAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_broadcast_created (createdAt)
);
