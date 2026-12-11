module.exports = {
  apps: [
    {
      name: "social-publisher-api",
      script: "dist/src/index.js",
      cwd: "/opt/social-publisher-api",
      instances: 1,
      exec_mode: "fork",
      env: {
        NODE_ENV: "production"
      },
      time: true,
      max_memory_restart: "300M"
    }
  ]
};
