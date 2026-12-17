import prisma from '../config/prisma.js';

import {
  parseRentalChatReport,
  parsePositiveInteger,
} from './adminRentalReports.controller.js';

const DAY = 86400000;
const OFFSET = 330 * 60000;

// Sri Lanka date format
const dateKey = (date) =>
  new Date(+date + OFFSET).toISOString().slice(0, 10);

const invalid = (message) =>
  Object.assign(new Error(message), {
    statusCode: 400,
  });

// Validate dashboard date range
export function dashboardRange(query, now = new Date()) {
  const today = dateKey(now);
  const { start, end = today } = query;

  const parse = (value) => {
    if (
      typeof value !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}$/.test(value)
    ) {
      throw invalid('Choose valid start and end dates.');
    }

    const date = new Date(value + 'T00:00:00+05:30');

    if (!Number.isFinite(+date) || dateKey(date) !== value) {
      throw invalid('Choose valid start and end dates.');
    }

    return date;
  };

  const last = parse(end);

  const first =
    start === undefined
      ? new Date(+last - 29 * DAY)
      : parse(start);

  const days = (+last - +first) / DAY + 1;

  if (days < 1 || days > 366 || end > today) {
    throw invalid('Choose 1–366 days ending today or earlier.');
  }

  return {
    start: dateKey(first),
    end,
    days,
    window: {
      gte: first,
      lt: new Date(+last + DAY),
    },
  };
}

const open = {
  in: ['PENDING', 'UNDER_REVIEW'],
};

const account = {
  role: { not: 'ADMIN' },
};

const counts = (groups) =>
  Object.fromEntries(
    groups.map((g) => [g.status, g._count._all])
  );

const sum = (obj) =>
  Object.values(obj).reduce((n, count) => n + count, 0);

// Load dashboard statistics
export async function loadDashboard(query, now = new Date()) {
  const range = dashboardRange(query, now);
  const { window, days, start, end } = range;

  const statusGroups = (model) =>
    model.groupBy({
      by: ['status'],
      _count: { _all: true },
    });

  const activeCategories = (model, status) =>
    model.groupBy({
      by: ['categoryId'],
      where: { status },
      _count: { _all: true },
    });

  const [
    users,
    verified,
    productGroups,
    rentalGroups,
    bookingGroups,
    ratings,
    pending,
    edits,
    reports,
    registrations,
    profiles,
    products,
    rentals,
    bookings,
    reviews,
    filed,
    categories,
    activeProducts,
    activeRentals,
    suspended,
    providers,
  ] = await Promise.all([
    prisma.user.count({
      where: account,
    }),

    prisma.providerProfile.count({
      where: { verificationStatus: 'VERIFIED' },
    }),

    statusGroups(prisma.marketplaceProduct),
    statusGroups(prisma.rentalListing),
    statusGroups(prisma.rentalBooking),

    prisma.review.aggregate({
      where: { status: 'PUBLISHED' },
      _avg: { rating: true },
      _count: { _all: true },
    }),

    prisma.providerProfile.findMany({
      where: { verificationStatus: 'PENDING' },
      select: { createdAt: true },
    }),

    prisma.marketplaceProduct.count({
      where: { status: 'PENDING_REVIEW' },
    }),

    prisma.report.findMany({
      where: { status: open },
      select: {
        entityType: true,
        entityId: true,
        description: true,
        reportedUserId: true,
        createdAt: true,
      },
    }),

    prisma.user.findMany({
      where: {
        ...account,
        createdAt: window,
      },
      select: {
        id: true,
        createdAt: true,
      },
    }),

    prisma.providerProfile.findMany({
      where: {
        OR: [
          { createdAt: window },
          { verifiedAt: window },
        ],
      },
      select: {
        id: true,
        displayName: true,
        createdAt: true,
        verifiedAt: true,
      },
    }),

    prisma.marketplaceProduct.findMany({
      where: {
        OR: [
          { createdAt: window },
          { status: 'SOLD', soldAt: window },
        ],
      },
      select: {
        id: true,
        title: true,
        providerId: true,
        categoryId: true,
        createdAt: true,
        soldAt: true,
        status: true,
        price: true,
      },
    }),

    prisma.rentalListing.findMany({
      where: { createdAt: window },
      select: {
        id: true,
        title: true,
        createdAt: true,
      },
    }),

    prisma.rentalBooking.findMany({
      where: { createdAt: window },
      select: {
        id: true,
        status: true,
        createdAt: true,
        totalPrice: true,
        rentalListing: {
          select: {
            categoryId: true,
            providerId: true,
            title: true,
          },
        },
      },
    }),

    prisma.review.findMany({
      where: {
        createdAt: window,
        status: 'PUBLISHED',
      },
      select: {
        id: true,
        providerId: true,
        rating: true,
        createdAt: true,
      },
    }),

    prisma.report.findMany({
      where: { createdAt: window },
      select: {
        id: true,
        entityType: true,
        entityId: true,
        reportedUserId: true,
        description: true,
        createdAt: true,
      },
    }),

    prisma.category.findMany({
      select: {
        id: true,
        name: true,
      },
    }),

    activeCategories(
      prisma.marketplaceProduct,
      'AVAILABLE'
    ),

    activeCategories(
      prisma.rentalListing,
      'ACTIVE'
    ),

    prisma.marketplaceProduct.groupBy({
      by: ['providerId'],
      where: { status: 'DEACTIVATED' },
      _count: { _all: true },
    }),

    prisma.providerProfile.findMany({
      select: {
        id: true,
        displayName: true,
        userId: true,
        verificationStatus: true,
      },
    }),
  ]);

  const marketplace = counts(productGroups);
  const rental = counts(rentalGroups);
  const booking = counts(bookingGroups);

  const categoryNames = new Map(
    categories.map((c) => [c.id, c.name])
  );

  const categoryRows = (groups) =>
    groups
      .map((g) => ({
        label: categoryNames.get(g.categoryId),
        count: g._count._all,
      }))
      .sort((a, b) => b.count - a.count);

  const categoryTotals = (list) => {
    const tally = new Map();

    for (const { categoryId } of list) {
      tally.set(
        categoryId,
        (tally.get(categoryId) || 0) + 1
      );
    }

    return categoryRows(
      Array.from(tally, ([categoryId, n]) => ({
        categoryId,
        _count: { _all: n },
      }))
    );
  };

  const stats = new Map(
    providers.map((p) => [
      p.id,
      {
        id: p.id,
        name: p.displayName,
        verified: p.verificationStatus === 'VERIFIED',
        sold: 0,
        completed: 0,
        cancelled: 0,
        reviews: 0,
        stars: 0,
        reports: 0,
        suspended: 0,
      },
    ])
  );

  const byUser = new Map(
    providers.map((p) => [
      p.userId,
      stats.get(p.id),
    ])
  );

  const histogram = [0, 0, 0, 0, 0];

  const step = days <= 31 ? 1 : days <= 98 ? 7 : 30;

  const series = Array.from(
    { length: Math.ceil(days / step) },
    (_, i) => ({
      date: dateKey(+window.gte + i * step * DAY),
      until: dateKey(
        +window.gte +
          (Math.min(days, (i + 1) * step) - 1) * DAY
      ),
      users: 0,
      providers: 0,
      verified: 0,
      products: 0,
      rentals: 0,
      sold: 0,
      completed: 0,
      bookings: 0,
    })
  );

  const activity = [];

  function record(date, metric, event, detail, path) {
    if (!date || date < window.gte || date >= window.lt) {
      return;
    }

    if (metric) {
      const index = Math.floor(
        (date - window.gte) / (step * DAY)
      );

      series[index][metric]++;
    }

    activity.push({
      date,
      event,
      detail,
      path,
    });
  }

  for (const u of registrations) {
    record(
      u.createdAt,
      'users',
      'Account registered',
      '#' + u.id,
      'accounts'
    );
  }

  for (const p of profiles) {
    record(
      p.createdAt,
      'providers',
      'Provider registered',
      p.displayName,
      '/verifications'
    );

    record(
      p.verifiedAt,
      'verified',
      'Provider verified',
      p.displayName,
      '/providers?id=' + p.id
    );
  }

  const sold = [];
  let salesValue = 0;

  for (const p of products) {
    const path = '/marketplace-listings?id=' + p.id;

    record(
      p.createdAt,
      'products',
      'Product listed',
      p.title,
      path
    );

    if (
      p.status === 'SOLD' &&
      p.soldAt >= window.gte &&
      p.soldAt < window.lt
    ) {
      record(
        p.soldAt,
        'sold',
        'Product sold',
        p.title,
        path
      );

      sold.push(p);
      salesValue += Number(p.price);

      if (stats.has(p.providerId)) {
        stats.get(p.providerId).sold++;
      }
    }
  }

  for (const r of rentals) {
    record(
      r.createdAt,
      'rentals',
      'Rental listed',
      r.title,
      'rentals'
    );
  }

  let bookingValue = 0;
  const completed = [];
  const bookingPeriod = {};

  for (const b of bookings) {
    const listing = b.rentalListing;
    const provider = stats.get(listing.providerId);

    record(
      b.createdAt,
      'bookings',
      'Booking created',
      listing.title,
      'bookings'
    );

    bookingPeriod[b.status] =
      (bookingPeriod[b.status] || 0) + 1;

    if (b.status === 'CANCELLED' && provider) {
      provider.cancelled++;
    }

    if (b.status === 'COMPLETED') {
      const index = Math.floor(
        (b.createdAt - window.gte) / (step * DAY)
      );

      series[index].completed++;

      completed.push(listing);
      bookingValue += Number(b.totalPrice);

      if (provider) {
        provider.completed++;
      }
    }
  }

  for (const r of reviews) {
    histogram[r.rating - 1]++;

    const provider = stats.get(r.providerId);

    if (provider) {
      provider.reviews++;
      provider.stars += r.rating;
    }

    record(
      r.createdAt,
      null,
      'Review posted',
      r.rating + '/5 · ' + (provider?.name || 'Provider'),
      '/reviews'
    );
  }

  // Include rental and chat report activity
  for (const r of filed) {
    let path = 'reports';

    if (r.entityType === 'MARKETPLACE_LISTING') {
      path = '/reports';
    } else if (r.entityType === 'RENTAL_LISTING') {
      path = '/reports?type=rental';
    } else if (parseRentalChatReport(r)) {
      path = '/reports?type=chat';
    }

    record(
      r.createdAt,
      null,
      'Report filed',
      '#' +
        r.id +
        ' · ' +
        r.entityType.toLowerCase().replaceAll('_', ' '),
      path
    );
  }

  for (const r of reports) {
    const provider = byUser.get(r.reportedUserId);

    if (provider) {
      provider.reports++;
    }
  }

  for (const group of suspended) {
    if (stats.has(group.providerId)) {
      stats.get(group.providerId).suspended =
        group._count._all;
    }
  }

  const performance = [...stats.values()].map(
    ({ stars, ...row }) => ({
      ...row,
      rating: row.reviews
        ? stars / row.reviews
        : null,
      transactions: row.sold + row.completed,
    })
  );

  const top = performance
    .filter((p) => p.transactions)
    .sort(
      (a, b) =>
        b.transactions - a.transactions ||
        b.id - a.id
    )
    .slice(0, 5);

  const attention = performance
    .filter(
      (p) =>
        p.reports ||
        p.suspended ||
        p.cancelled >= 3 ||
        (p.reviews >= 3 && p.rating < 3)
    )
    .sort(
      (a, b) =>
        b.reports - a.reports ||
        b.suspended - a.suspended ||
        b.cancelled - a.cancelled
    );

  const reportQueue = (type) =>
    reports.filter((r) => r.entityType === type);

  const marketplaceReports = reportQueue(
    'MARKETPLACE_LISTING'
  );

  const rentalReports = reportQueue('RENTAL_LISTING');

  const older = (list) =>
    list.filter(
      (row) => now - row.createdAt > 2 * DAY
    ).length;

  const queues = [
    [
      'Provider verifications',
      pending.length,
      older(pending),
      '/verifications?status=pending',
    ],
    [
      'Marketplace reports',
      marketplaceReports.length,
      older(marketplaceReports),
      '/reports',
    ],
    [
      'Rental reports',
      rentalReports.length,
      older(rentalReports),
      '/reports?type=rental',
    ],
    [
      'Product resubmissions',
      edits,
      null,
      '/marketplace-listings?status=PENDING_REVIEW',
    ],
  ];

  // Rental chat reports queue
  const chatReports = reports.filter(
    parseRentalChatReport
  );

  queues.push([
    'Rental chat reports',
    chatReports.length,
    older(chatReports),
    '/reports?type=chat',
  ]);

  const other = reports.filter(
    (r) =>
      ![
        'MARKETPLACE_LISTING',
        'RENTAL_LISTING',
      ].includes(r.entityType) &&
      !parseRentalChatReport(r)
  );

  if (other.length) {
    queues.push([
      'Other reports',
      other.length,
      older(other),
      'reports',
    ]);
  }

  return {
    start,
    end,
    now,
    series,
    top,
    attention,
    queues,
    histogram,
    bookingPeriod,

    current: {
      users,
      verified,
      marketplace,
      rental,
      booking,
      bookings: sum(booking),
      reports: reports.length,
      mean: ratings._avg.rating,
      reviews: ratings._count._all,
    },

    categories: {
      marketplace: categoryRows(activeProducts),
      rentals: categoryRows(activeRentals),
      sold: categoryTotals(sold),
      booked: categoryTotals(
        bookings.map((b) => b.rentalListing)
      ),
    },

    salesValue,
    bookingValue,

    activity: activity
      .sort((a, b) => b.date - a.date)
      .slice(0, 50),
  };
}

// Get admin dashboard
export async function dashboard(req, res) {
  try {
    return res.json({
      data: await loadDashboard(req.query),
    });
  } catch (error) {
    if (error.statusCode === 400) {
      return res.status(400).json({
        message: error.message,
      });
    }

    console.error('Dashboard error', error);

    return res.status(500).json({
      message: 'Dashboard unavailable.',
    });
  }
}

// Get dashboard details with pagination
export async function dashboardDetails(req, res) {
  const { kind } = req.params;

  const page = parsePositiveInteger(
    req.query.page ?? '1'
  );

  if (page === null) {
    return res.status(400).json({
      message: 'Invalid page number.',
    });
  }

  const limit = 8;

  if (kind === 'badges') {
    try {
      const pendingProviders =
        await prisma.providerProfile.count({
          where: {
            verificationStatus: 'PENDING',
          },
        });

      return res.json({
        data: { pendingProviders },
      });
    } catch {
      return res.status(500).json({
        message: 'Could not load badge counts.',
      });
    }
  }

  try {
    const options = {
      accounts: [
        prisma.user,
        account,
        {
          role: true,
          userProfile: {
            select: { fullName: true },
          },
          providerProfile: {
            select: { displayName: true },
          },
        },
      ],

      rentals: [
        prisma.rentalListing,
        { status: 'ACTIVE' },
        {
          title: true,
          provider: {
            select: { displayName: true },
          },
        },
      ],

      bookings: [
        prisma.rentalBooking,
        {},
        {
          bookingNumber: true,
          rentalListing: {
            select: { title: true },
          },
        },
      ],

      reports: [
        prisma.report,
        { status: open },
        {
          entityType: true,
          entityId: true,
          reasonType: true,
        },
      ],

      rentalReports: [
        prisma.report,
        {
          status: open,
          entityType: 'RENTAL_LISTING',
        },
        {
          entityType: true,
          entityId: true,
          reasonType: true,
        },
      ],
    };

    if (!Object.hasOwn(options, kind)) {
      throw invalid('Unknown dashboard list.');
    }

    const [model, where, fields] = options[kind];

    const total = await model.count({ where });

    const lastPage = Math.max(
      1,
      Math.ceil(total / limit)
    );

    const rows =
      page > lastPage || total === 0
        ? []
        : await model.findMany({
            where,
            select: {
              ...fields,
              id: true,
              status: true,
              createdAt: true,
            },
            orderBy: [
              { createdAt: 'desc' },
              { id: 'desc' },
            ],
            skip: (page - 1) * limit,
            take: limit,
          });

    return res.json({
      data: {
        rows,
        total,
        limit,
      },
    });
  } catch (error) {
    if (error.statusCode === 400) {
      return res.status(400).json({
        message: error.message,
      });
    }

    console.error('Dashboard details error', error);

    return res.status(500).json({
      message: 'Could not load dashboard details.',
    });
  }
}