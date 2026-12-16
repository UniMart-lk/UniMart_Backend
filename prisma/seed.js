import { PrismaClient } from '@prisma/client';
import bcrypt from 'bcryptjs';

const prisma = new PrismaClient();

async function main() {
  console.log('🌱 Starting database seed...');

  const defaultPassword = await bcrypt.hash('Password123!', 10);

  // 1. Seed Categories
  const categories = [
    { name: 'Vehicles', slug: 'vehicles', type: 'RENTAL', description: 'Motorcycles, Bicycles, Cars' },
    { name: 'Event & Camping Equipment', slug: 'equipment', type: 'RENTAL', description: 'Tents, Projectors, Speakers' },
    { name: 'Books', slug: 'books', type: 'MARKETPLACE', description: 'Textbooks, Notes, Course packs' },
    { name: 'Electronics', slug: 'electronics', type: 'MARKETPLACE', description: 'Phones, Laptops, Gadgets, Calculators' },
    { name: 'Furniture', slug: 'furniture', type: 'MARKETPLACE', description: 'Tables, Chairs, Desks, Racks' },
    { name: 'Clothing', slug: 'clothing', type: 'MARKETPLACE', description: 'Clothes, Shoes, Accessories' },
    { name: 'Stationery', slug: 'stationery', type: 'MARKETPLACE', description: 'Pens, Notebooks, Study items' },
    { name: 'Sports', slug: 'sports', type: 'MARKETPLACE', description: 'Bikes, Gym Gear, Sports Equipment' },
    { name: 'Hostel Essentials', slug: 'hostel-essentials', type: 'MARKETPLACE', description: 'Fans, Kettles, Bedding' },
    { name: 'Other', slug: 'other', type: 'MARKETPLACE', description: 'Other second-hand items' },
  ];

  for (const cat of categories) {
    await prisma.category.upsert({
      where: { slug: cat.slug },
      update: { name: cat.name, type: cat.type, description: cat.description },
      create: cat,
    });
  }

  // 2. Seed Admin Users
  const primaryAdminPassword = await bcrypt.hash('admin123', 10);

  await prisma.user.upsert({
    where: { email: 'admin@unimart.lk' },
    update: {
      passwordHash: primaryAdminPassword,
      role: 'ADMIN',
      status: 'ACTIVE',
      emailVerified: true,
    },
    create: {
      email: 'admin@unimart.lk',
      passwordHash: primaryAdminPassword,
      role: 'ADMIN',
      status: 'ACTIVE',
      emailVerified: true,
      userProfile: {
        create: {
          fullName: 'Super Admin',
          userType: 'EXTERNAL',
          isCompleted: true,
        },
      },
    },
  });

  await prisma.user.upsert({
    where: { email: 'admin@unimart.com' },
    update: {},
    create: {
      email: 'admin@unimart.com',
      passwordHash: defaultPassword,
      role: 'ADMIN',
      status: 'ACTIVE',
      emailVerified: true,
      userProfile: {
        create: {
          fullName: 'UniMart System Admin',
          userType: 'EXTERNAL',
          isCompleted: true,
        },
      },
    },
  });

  // 3. Seed Provider Users
  // Provider 1: Dilshan Silva (Student)
  const dilshanUser = await prisma.user.upsert({
    where: { email: 'dilshan@campus.ac.lk' },
    update: {},
    create: {
      email: 'dilshan@campus.ac.lk',
      passwordHash: defaultPassword,
      role: 'PROVIDER',
      status: 'ACTIVE',
      emailVerified: true,
      contactNumber: '+94719876543',
      userProfile: {
        create: {
          fullName: 'Dilshan Silva',
          userType: 'STUDENT',
          university: 'Sabaragamuwa University of Sri Lanka',
          faculty: 'Faculty of Applied Sciences',
          universityEmail: 'dilshan@campus.ac.lk',
          universityIdNumber: 'AS/2021/045',
          profilePictureUrl: 'https://images.unsplash.com/photo-1535713875002-d1d0cf377fde?w=400&q=80',
          isCompleted: true,
        },
      },
      providerProfile: {
        create: {
          providerType: 'STUDENT_PROVIDER',
          displayName: 'Dilshan Silva',
          description: 'Undergraduate student selling verified academic textbooks and hostel equipment.',
          verificationStatus: 'VERIFIED',
          verifiedAt: new Date(),
          overallRating: 4.8,
          totalReviews: 18,
        },
      },
    },
    include: { providerProfile: true },
  });

  // Provider 2: Kasun Perera (External Provider / Tech Vendor)
  const kasunUser = await prisma.user.upsert({
    where: { email: 'provider@campus.ac.lk' },
    update: {},
    create: {
      email: 'provider@campus.ac.lk',
      passwordHash: defaultPassword,
      role: 'PROVIDER',
      status: 'ACTIVE',
      emailVerified: true,
      contactNumber: '+94711234567',
      userProfile: {
        create: {
          fullName: 'Kasun Perera',
          userType: 'EXTERNAL',
          profilePictureUrl: 'https://images.unsplash.com/photo-1507003211169-0a1dd7228f2d?w=400&q=80',
          isCompleted: true,
        },
      },
      providerProfile: {
        create: {
          providerType: 'EXTERNAL_PROVIDER',
          displayName: 'Kasun Perera (Campus Tech)',
          description: 'Certified tech seller providing verified gadgets, phones, and accessories for campus students.',
          verificationStatus: 'VERIFIED',
          verifiedAt: new Date(),
          overallRating: 4.9,
          totalReviews: 25,
        },
      },
    },
    include: { providerProfile: true },
  });

  // Provider 3: Nimal Bandara (Student)
  const nimalUser = await prisma.user.upsert({
    where: { email: 'nimal@campus.ac.lk' },
    update: {},
    create: {
      email: 'nimal@campus.ac.lk',
      passwordHash: defaultPassword,
      role: 'PROVIDER',
      status: 'ACTIVE',
      emailVerified: true,
      contactNumber: '+94772345678',
      userProfile: {
        create: {
          fullName: 'Nimal Bandara',
          userType: 'STUDENT',
          university: 'Sabaragamuwa University',
          faculty: 'Faculty of Social Sciences',
          profilePictureUrl: 'https://images.unsplash.com/photo-1500648767791-00dcc994a43e?w=400&q=80',
          isCompleted: true,
        },
      },
      providerProfile: {
        create: {
          providerType: 'STUDENT_PROVIDER',
          displayName: 'Nimal Bandara',
          description: 'Final year student passing down reliable furniture and hostel essentials.',
          verificationStatus: 'VERIFIED',
          verifiedAt: new Date(),
          overallRating: 4.5,
          totalReviews: 14,
        },
      },
    },
    include: { providerProfile: true },
  });

  // Provider 4: Saman Kumara (Student)
  const samanUser = await prisma.user.upsert({
    where: { email: 'saman@campus.ac.lk' },
    update: {},
    create: {
      email: 'saman@campus.ac.lk',
      passwordHash: defaultPassword,
      role: 'PROVIDER',
      status: 'ACTIVE',
      emailVerified: true,
      contactNumber: '+94783456789',
      userProfile: {
        create: {
          fullName: 'Saman Kumara',
          userType: 'STUDENT',
          university: 'Sabaragamuwa University',
          faculty: 'Faculty of Geomatics',
          profilePictureUrl: 'https://images.unsplash.com/photo-1492562080023-ab3db95bfbce?w=400&q=80',
          isCompleted: true,
        },
      },
      providerProfile: {
        create: {
          providerType: 'STUDENT_PROVIDER',
          displayName: 'Saman Kumara',
          description: 'Cycling and outdoor sports enthusiast selling well-maintained gear.',
          verificationStatus: 'VERIFIED',
          verifiedAt: new Date(),
          overallRating: 4.8,
          totalReviews: 30,
        },
      },
    },
    include: { providerProfile: true },
  });

  // 4. Seed Regular Users (Buyers/Renters)
  const renterUser = await prisma.user.upsert({
    where: { email: 'renter@campus.ac.lk' },
    update: {},
    create: {
      email: 'renter@campus.ac.lk',
      passwordHash: defaultPassword,
      role: 'USER',
      status: 'ACTIVE',
      emailVerified: true,
      contactNumber: '+94779876543',
      userProfile: {
        create: {
          fullName: 'Nimali Silva',
          userType: 'STUDENT',
          university: 'University of Colombo',
          faculty: 'Faculty of Arts',
          universityEmail: 'renter@campus.ac.lk',
          universityIdNumber: 'AR/2022/4512',
          profilePictureUrl: 'https://images.unsplash.com/photo-1494790108377-be9c29b29330?w=200&q=80',
          isCompleted: true,
        },
      },
    },
  });

  const buyer2User = await prisma.user.upsert({
    where: { email: 'malithi@campus.ac.lk' },
    update: {},
    create: {
      email: 'malithi@campus.ac.lk',
      passwordHash: defaultPassword,
      role: 'USER',
      status: 'ACTIVE',
      emailVerified: true,
      contactNumber: '+94771122334',
      userProfile: {
        create: {
          fullName: 'Malithi Fernando',
          userType: 'STUDENT',
          university: 'Sabaragamuwa University of Sri Lanka',
          faculty: 'Faculty of Applied Sciences',
          universityEmail: 'malithi@campus.ac.lk',
          universityIdNumber: 'AS/2022/019',
          profilePictureUrl: 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=200&q=80',
          isCompleted: true,
        },
      },
    },
  });

  // 5. Seed Provider Service Reviews into `reviews` table
  const buyer3User = await prisma.user.upsert({
    where: { email: 'dineth@campus.ac.lk' },
    update: {},
    create: {
      email: 'dineth@campus.ac.lk',
      passwordHash: defaultPassword,
      role: 'USER',
      status: 'ACTIVE',
      emailVerified: true,
      contactNumber: '+94775566778',
      userProfile: {
        create: {
          fullName: 'Dineth Wickramasinghe',
          userType: 'STUDENT',
          university: 'Sabaragamuwa University of Sri Lanka',
          faculty: 'Faculty of Computing',
          universityEmail: 'dineth@campus.ac.lk',
          universityIdNumber: 'CO/2022/088',
          profilePictureUrl: 'https://images.unsplash.com/photo-1570295999919-56ceb5ecca61?w=200&q=80',
          isCompleted: true,
        },
      },
    },
  });

  const providerReviewsSeed = [
    {
      userId: renterUser.id,
      providerId: dilshanUser.providerProfile.id,
      transactionType: 'MARKETPLACE',
      transactionId: 1001,
      rating: 5,
      comment: 'Very responsive and honest student seller. Smooth handover near the main library.',
    },
    {
      userId: buyer2User.id,
      providerId: dilshanUser.providerProfile.id,
      transactionType: 'MARKETPLACE',
      transactionId: 1002,
      rating: 5,
      comment: 'Items are always exactly as described. Fast communication and fair prices.',
    },
    {
      userId: buyer3User.id,
      providerId: dilshanUser.providerProfile.id,
      transactionType: 'MARKETPLACE',
      transactionId: 1007,
      rating: 4,
      comment: 'Polite seller and quick replies. Easy meetup at the faculty canteen.',
    },
    {
      userId: renterUser.id,
      providerId: kasunUser.providerProfile.id,
      transactionType: 'MARKETPLACE',
      transactionId: 1003,
      rating: 5,
      comment: 'Trustworthy seller! Allowed full inspection before purchase and very punctual.',
    },
    {
      userId: buyer2User.id,
      providerId: kasunUser.providerProfile.id,
      transactionType: 'MARKETPLACE',
      transactionId: 1004,
      rating: 5,
      comment: 'Great service and very helpful answering all technical questions.',
    },
    {
      userId: renterUser.id,
      providerId: nimalUser.providerProfile.id,
      transactionType: 'MARKETPLACE',
      transactionId: 1005,
      rating: 5,
      comment: 'Friendly seller and very accommodating with pickup times.',
    },
    {
      userId: buyer2User.id,
      providerId: samanUser.providerProfile.id,
      transactionType: 'MARKETPLACE',
      transactionId: 1006,
      rating: 5,
      comment: 'Very reliable and helpful during pickup. Highly recommended!',
    },
  ];

  for (const rev of providerReviewsSeed) {
    await prisma.review.upsert({
      where: {
        userId_transactionType_transactionId: {
          userId: rev.userId,
          transactionType: rev.transactionType,
          transactionId: rev.transactionId,
        },
      },
      update: {
        rating: rev.rating,
        comment: rev.comment,
        status: 'PUBLISHED',
      },
      create: {
        ...rev,
        status: 'PUBLISHED',
      },
    });
  }

  console.log('🎉 Seeding finished successfully! Buyer/provider users and provider reviews are in the database.');
}

main()
  .catch((e) => {
    console.error('❌ Seeding error:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
