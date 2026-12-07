import { motion } from 'framer-motion';
import { AppStoreBadge, GooglePlayBadge } from './StoreBadge';
import heroBg from '@/assets/hero-bg.jpg';
import { trackDownloadClick } from '@/lib/analytics';

const APP_STORE_URL =
  'https://apps.apple.com/us/app/tribelife-app/id6759845843';
const PLAY_STORE_URL =
  'https://play.google.com/store/apps/details?id=com.tribelife.app';

const HeroSection = () => {
  return (
    <section
      aria-label="Hero"
      className="relative min-h-screen flex items-center justify-center overflow-hidden pt-20"
    >
      {/* Background */}
      <div className="absolute inset-0">
        <img
          src={heroBg}
          alt="People connecting in a local community"
          className="w-full h-full object-cover opacity-40"
        />
        <div className="absolute inset-0 bg-gradient-to-b from-background/60 via-background/40 to-background" />
      </div>

      {/* Floating orbs */}
      <div className="absolute top-1/4 left-1/4 w-64 h-64 rounded-full bg-secondary/10 blur-3xl animate-pulse-glow" />
      <div
        className="absolute bottom-1/3 right-1/4 w-48 h-48 rounded-full bg-primary/10 blur-3xl animate-pulse-glow"
        style={{ animationDelay: '1.5s' }}
      />

      <div className="relative z-10 container mx-auto px-6 text-center max-w-4xl">
        <motion.div
          initial={{ opacity: 0, y: 30 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.7, delay: 0.2 }}
        >
          <span className="inline-block gradient-bg text-primary-foreground text-xs font-bold uppercase tracking-widest px-4 py-1.5 rounded-full mb-8">
            Members-only · iOS &amp; Android
          </span>
        </motion.div>

        <motion.h1
          initial={{ opacity: 0, y: 30 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.7, delay: 0.35 }}
          className="text-4xl sm:text-5xl md:text-7xl font-bold leading-tight mb-6 text-balance"
        >
          A Private <span className="gradient-text">Jewish Network</span>,
          <br />
          Built for Our Tribe. Actually.
        </motion.h1>

        <motion.p
          initial={{ opacity: 0, y: 30 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.7, delay: 0.5 }}
          className="text-lg md:text-xl text-muted-foreground max-w-2xl mx-auto mb-10 leading-relaxed"
        >
          A vetted network for Jewish professionals, founders, creators,
          students, leaders and allies. You join by referral from a member, or
          via review from a team member. Inside: local and global chats, and
          networking beacons that hunt for what you need. This is our tribe,
          amplified.
        </motion.p>

        <motion.div
          initial={{ opacity: 0, y: 30 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.7, delay: 0.65 }}
          className="flex flex-col sm:flex-row items-center justify-center gap-4"
        >
          <AppStoreBadge
            href={APP_STORE_URL}
            onClick={() => trackDownloadClick('ios', 'hero_top')}
          />
          <GooglePlayBadge
            href={PLAY_STORE_URL}
            onClick={() => trackDownloadClick('android', 'hero_top')}
          />
        </motion.div>
      </div>
    </section>
  );
};

export default HeroSection;
