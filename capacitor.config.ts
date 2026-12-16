import { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.kasanovon.subnote',
  appName: 'SubNote',
  webDir: 'dist',
  server: {
    androidScheme: 'https',
    url: 'https://subnote.taila11db1.ts.net',
  },
};

export default config;
