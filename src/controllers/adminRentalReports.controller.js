import prisma from '../config/prisma.js';

const OPEN_STATUSES = ['PENDING', 'UNDER_REVIEW'];

const QUEUES = {
  open: { in: OPEN_STATUSES },
  approved: 'RESOLVED',
  dismissed: 'DISMISSED',
};

const LISTING_FILTER = {
  entityType: 'RENTAL_LISTING',
};

const CHAT_FILTER = {
  entityType: 'USER',
  description: {
    contains: '[rental chat ',
  },
};

const CHAT_MARKER =
  /^[^\[\r\n]+ \[rental chat (\d+), booking (\d+)\](?:: |$)/;

// Parse positive integers used for database IDs and pagination.
export function parseDatabaseId(value) {
  if (
    typeof value !== 'string' &&
    typeof value !== 'number'
  ) {
    return null;
  }

  const text = String(value);

  if (!/^\d+$/.test(text)) return null;

  const id = Number(text);

  return Number.isSafeInteger(id) && id > 0 && id <= 2147483647
    ? id
    : null;
}

export function parsePositiveInteger(value) {
  if (typeof value !== 'string' && typeof value !== 'number') {
    return null;
  }

  const text = String(value);

  if (!/^\d+$/.test(text)) return null;

  const integer = Number(text);

  return Number.isSafeInteger(integer) && integer > 0
    ? integer
    : null;
}

// Safe user fields
const personSelect = {
  id: true,
  email: true,
  status: true,
  userProfile: {
    select: {
      fullName: true,
    },
  },
};

// Report fields
const reportSelect = {
  id: true,
  entityType: true,
  entityId: true,
  reasonType: true,
  description: true,
  status: true,
  reporterId: true,
  reportedUserId: true,
  adminNotes: true,
  createdAt: true,
  resolvedAt: true,
  resolvedByAdminId: true,

  reporter: {
    select: personSelect,
  },

  reportedUser: {
    select: personSelect,
  },
};

// Rental listing fields
const listingSelect = {
  id: true,
  title: true,
  description: true,
  status: true,
  rentalPrice: true,
  rentalPeriod: true,

  provider: {
    select: {
      id: true,
      displayName: true,
    },
  },
};

// Validate database IDs
function validId(id) {
  return (
    Number.isSafeInteger(id) &&
    id > 0 &&
    id <= 2147483647
  );
}

// Create controlled errors
function failure(statusCode, message) {
  return Object.assign(new Error(message), {
    statusCode,
  });
}

// Handle errors without exposing database details
function respondError(res, error, fallback) {
  if (![400, 401, 403, 404, 409].includes(error.statusCode)) {
    console.error(fallback, error);

    return res.status(500).json({
      status: 'error',
      message: fallback,
    });
  }

  return res.status(error.statusCode).json({
    status: 'error',
    message: error.message,
  });
}

// Identify rental chat reference
export function parseRentalChatReport(report) {
  if (
    !report ||
    report.entityType !== 'USER' ||
    !validId(report.entityId)
  ) {
    return null;
  }

  if (
    report.reportedUserId != null &&
    report.entityId !== report.reportedUserId
  ) {
    return null;
  }

  const match = CHAT_MARKER.exec(
    report.description || ''
  );

  if (!match) {
    return null;
  }

  const conversationId = Number(match[1]);
  const bookingId = Number(match[2]);

  if (!validId(conversationId) || !validId(bookingId)) {
    return null;
  }

  return {
    conversationId,
    bookingId,
  };
}

function reportType(report) {
  return report.entityType === 'RENTAL_LISTING'
    ? 'listing'
    : 'chat';
}

// ==================================================
// GET ALL RENTAL REPORTS
// ==================================================

export async function listAdminRentalReports(req, res) {
  res.set('Cache-Control', 'no-store');

  try {
    const {
      type = 'listing',
      queue = 'open',
      page: requestedPage = '1',
      countOnly,
    } = req.query;

    // Validate report type
    if (
      typeof type !== 'string' ||
      !['listing', 'chat', 'all'].includes(type)
    ) {
      return res.status(400).json({
        message: 'Invalid report type.',
      });
    }

    // Validate report queue
    if (
      typeof queue !== 'string' ||
      !Object.hasOwn(QUEUES, queue)
    ) {
      return res.status(400).json({
        message: 'Invalid report queue.',
      });
    }

    // Validate page
    const pageNumber = Number(requestedPage);

    if (
      typeof requestedPage !== 'string' ||
      !/^\d+$/.test(requestedPage) ||
      !Number.isSafeInteger(pageNumber) ||
      pageNumber < 1
    ) {
      return res.status(400).json({
        message: 'Invalid page number.',
      });
    }

    const where = {
      status: QUEUES[queue],

      ...(type === 'all'
        ? {
            OR: [LISTING_FILTER, CHAT_FILTER],
          }
        : type === 'chat'
          ? CHAT_FILTER
          : LISTING_FILTER),
    };

    const total = await prisma.report.count({
      where,
    });

    // Return only report count
    if (countOnly === 'true') {
      return res.status(200).json({
        total,
      });
    }

    const limit = 10;

    const totalPages = Math.max(
      1,
      Math.ceil(total / limit)
    );

    const page = Math.min(pageNumber, totalPages);

    const reports = await prisma.report.findMany({
      where,
      select: reportSelect,

      skip: (page - 1) * limit,
      take: limit,

      orderBy: [
        { createdAt: 'desc' },
        { id: 'desc' },
      ],
    });

    // Collect reported rental listing IDs
    const listingIds = reports
      .filter(
        (report) =>
          report.entityType === 'RENTAL_LISTING'
      )
      .map((report) => report.entityId);

    const listings = listingIds.length
      ? await prisma.rentalListing.findMany({
          where: {
            id: {
              in: listingIds,
            },
          },

          select: {
            id: true,
            title: true,
            status: true,

            provider: {
              select: {
                displayName: true,
              },
            },
          },
        })
      : [];

    const listingMap = new Map(
      listings.map((listing) => [
        listing.id,
        listing,
      ])
    );

    const formattedReports = reports.map(
      (report) => ({
        ...report,

        type: reportType(report),

        listing:
          report.entityType === 'RENTAL_LISTING'
            ? listingMap.get(report.entityId) || null
            : null,

        chatReference:
          parseRentalChatReport(report),
      })
    );

    return res.status(200).json({
      page,
      limit,
      total,
      totalPages,
      reports: formattedReports,
    });
  } catch (error) {
    return respondError(
      res,
      error,
      'Could not load rental reports.'
    );
  }
}

// ==================================================
// FIND SPECIFIC RENTAL REPORT
// ==================================================

async function findRentalReport(id) {
  const report = await prisma.report.findFirst({
    where: {
      id,

      OR: [LISTING_FILTER, CHAT_FILTER],
    },

    select: reportSelect,
  });

  if (
    !report ||
    (
      reportType(report) === 'chat' &&
      !parseRentalChatReport(report)
    )
  ) {
    throw failure(404, 'Rental report not found.');
  }

  return report;
}

// ==================================================
// GET RENTAL REPORT DETAILS
// ==================================================

export async function getAdminRentalReport(req, res) {
  res.set('Cache-Control', 'no-store');

  try {
    const id = Number(req.params.reportId);

    if (!validId(id)) {
      throw failure(400, 'Invalid report ID.');
    }

    const report = await findRentalReport(id);
    const type = reportType(report);

    // Rental listing report
    if (type === 'listing') {
      const listing =
        await prisma.rentalListing.findUnique({
          where: {
            id: report.entityId,
          },

          select: listingSelect,
        });

      return res.status(200).json({
        report: {
          ...report,
          type,
        },

        listing,
      });
    }

    // Rental chat report
    const reference = parseRentalChatReport(report);

    const {
      conversationId,
      bookingId,
    } = reference;

    const participants = [
      report.reporterId,
      report.entityId,
    ].sort((a, b) => a - b);

    // Verify conversation ownership
    const conversation =
      await prisma.conversation.findFirst({
        where: {
          id: conversationId,
          itemType: 'RENTAL',
          itemId: bookingId,

          participantOneId: participants[0],
          participantTwoId: participants[1],
        },

        select: {
          id: true,
        },
      });

    // Conversation is missing or invalid
    if (!conversation) {
      return res.status(200).json({
        report: {
          ...report,
          type,
        },

        evidence: null,
      });
    }

    // Verify related booking
    const booking =
      await prisma.rentalBooking.findUnique({
        where: {
          id: bookingId,
        },

        select: {
          id: true,
          bookingNumber: true,
          status: true,
          startDate: true,
          endDate: true,
          userId: true,

          rentalListing: {
            select: {
              id: true,
              title: true,

              provider: {
                select: {
                  userId: true,
                  displayName: true,
                },
              },
            },
          },
        },
      });

    const bookingParticipants = booking
      ? [
          booking.userId,
          booking.rentalListing.provider.userId,
        ].sort((a, b) => a - b)
      : [];

    // Prevent access to unrelated booking messages
    if (
      !booking ||
      bookingParticipants[0] !== participants[0] ||
      bookingParticipants[1] !== participants[1]
    ) {
      return res.status(200).json({
        report: {
          ...report,
          type,
        },

        evidence: null,
      });
    }

    // Get messages sent before the report was submitted
    const rows = await prisma.message.findMany({
      where: {
        conversationId,

        createdAt: {
          lte: report.createdAt,
        },
      },

      select: {
        id: true,
        senderId: true,
        messageContent: true,
        createdAt: true,
      },

      orderBy: [
        { createdAt: 'desc' },
        { id: 'desc' },
      ],

      take: 101,
    });

    const messages = rows
      .slice(0, 100)
      .reverse();

    return res.status(200).json({
      report: {
        ...report,
        type,
      },

      evidence: {
        conversationId,
        booking,
        messages,
        hasOlderMessages: rows.length > 100,
      },
    });
  } catch (error) {
    return respondError(
      res,
      error,
      'Could not load rental report details.'
    );
  }
}

// ==================================================
// APPROVE OR DISMISS REPORT
// ==================================================

export async function decideRentalReport({
  id,
  adminId,
  decision,
  note = '',
  listingId,
}) {
  // Validate report ID
  if (!validId(id)) {
    throw failure(400, 'Invalid report ID.');
  }

  // Validate administrator ID
  if (!validId(adminId)) {
    throw failure(401, 'Invalid administrator.');
  }

  // Validate optional listing ID
  if (
    listingId !== undefined &&
    !validId(listingId)
  ) {
    throw failure(400, 'Invalid listing ID.');
  }

  // Validate decision
  if (!['approve', 'dismiss'].includes(decision)) {
    throw failure(400, 'Invalid report decision.');
  }

  // Validate notes
  if (
    typeof note !== 'string' ||
    note.length > 1000
  ) {
    throw failure(
      400,
      'Admin notes must not exceed 1000 characters.'
    );
  }

  // Perform all database changes in one transaction
  return prisma.$transaction(async (tx) => {
    const report = await tx.report.findFirst({
      where: {
        id,

        ...(listingId === undefined
          ? {
              OR: [LISTING_FILTER, CHAT_FILTER],
            }
          : {
              ...LISTING_FILTER,
              entityId: listingId,
            }),
      },

      select: {
        id: true,
        entityType: true,
        entityId: true,
        reportedUserId: true,
        description: true,
        status: true,
      },
    });

    if (
      !report ||
      (
        reportType(report) === 'chat' &&
        !parseRentalChatReport(report)
      )
    ) {
      throw failure(404, 'Rental report not found.');
    }

    const approved = decision === 'approve';

    // Concurrency protection:
    // Only update reports that are still open
    const result = await tx.report.updateMany({
      where: {
        id,

        status: {
          in: OPEN_STATUSES,
        },
      },

      data: {
        status: approved
          ? 'RESOLVED'
          : 'DISMISSED',

        adminNotes: note.trim() || null,

        resolvedByAdminId: adminId,
        resolvedAt: new Date(),
      },
    });

    // Stop duplicate report decisions
    if (result.count === 0) {
      throw failure(
        409,
        'This report has already been reviewed.'
      );
    }

    // Deactivate reported rental listing
    if (
      approved &&
      report.entityType === 'RENTAL_LISTING'
    ) {
      await tx.rentalListing.updateMany({
        where: {
          id: report.entityId,
        },

        data: {
          status: 'DEACTIVATED',
        },
      });
    }

    return tx.report.findUnique({
      where: {
        id,
      },

      select: reportSelect,
    });
  });
}

// ==================================================
// ADMIN REPORT DECISION ENDPOINT
// ==================================================

export async function reviewAdminRentalQueueReport(
  req,
  res
) {
  res.set('Cache-Control', 'no-store');

  try {
    const report = await decideRentalReport({
      id: Number(req.params.reportId),
      adminId: req.user?.id,
      decision: req.body?.decision,
      note: req.body?.note,
    });

    return res.status(200).json({
      status: 'success',

      message: 'Report reviewed successfully.',

      data: {
        report,
      },
    });
  } catch (error) {
    return respondError(
      res,
      error,
      'Could not save report decision.'
    );
  }
}
