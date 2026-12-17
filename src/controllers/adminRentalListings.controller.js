import prisma from '../config/prisma.js';

import {
  decideRentalReport,
  parseDatabaseId,
  parsePositiveInteger,
} from './adminRentalReports.controller.js';

function mapStatusFilterToEnum(status) {
  const upper =
    typeof status === 'string'
      ? status.toUpperCase()
      : '';

  if (upper === 'SUSPENDED' || upper === 'DEACTIVATED') {
    return 'DEACTIVATED';
  }

  if (upper === 'ACTIVE') return 'ACTIVE';
  if (upper === 'INACTIVE') return 'INACTIVE';

  return null;
}

// Validate multiple listing IDs
function parseListingIds(rawIds) {
  if (
    !Array.isArray(rawIds) ||
    rawIds.length < 1 ||
    rawIds.length > 100
  ) {
    return null;
  }

  const ids = rawIds.map(parseDatabaseId);

  return ids.some((id) => id === null)
    ? null
    : [...new Set(ids)];
}

// Validate admin notes
function parseNote(value = '') {
  return typeof value === 'string' &&
    value.length <= 1000
    ? value.trim()
    : null;
}

function invalidRequest(res, message) {
  return res.status(400).json({
    status: 'error',
    message,
  });
}

// Add availability and report information
function enrichListing(
  listing,
  reportsByListing = new Map()
) {
  const assets = Array.isArray(listing.assets)
    ? listing.assets
    : [];

  const totalAssets = assets.length;
<<<<<<< HEAD

  const availableAssets =
    listing.status === 'BOOKED'
      ? 0
      : assets.filter(
          (a) => a.status === 'AVAILABLE'
        ).length;

  const reports =
    reportsByListing.get(listing.id) || [];

=======
  const availableAssets = listing.status === 'BOOKED' ? 0 : assets.filter((a) => a.status === 'AVAILABLE').length;
  const reports = reportsByListing.get(listing.id) || [];
>>>>>>> 90e82ccaca04e6bd724314e4386711fb62a3498b
  const openReportsCount = reports.filter((r) =>
    ['PENDING', 'UNDER_REVIEW'].includes(r.status)
  ).length;

  return {
    ...listing,
    totalAssets,
    availableAssets,
    reports,
    openReportsCount,
  };
}

// Get rental listings
export async function listAdminRentalListings(
  req,
  res
) {
  try {
    const page = parsePositiveInteger(
      req.query.page ?? '1'
    );

    const requestedLimit = parsePositiveInteger(
      req.query.limit ?? '10'
    );

    if (page === null || requestedLimit === null) {
      return invalidRequest(
        res,
        'Invalid pagination.'
      );
    }

    const limit = Math.min(100, requestedLimit);

    const {
      search,
      status,
      category,
      availability,
      sort,
    } = req.query;

    if (
      [search, status, category, availability, sort]
        .some(
          (value) =>
            value !== undefined &&
            (
              typeof value !== 'string' ||
              value.length > 200
            )
        )
    ) {
      return invalidRequest(
        res,
        'Invalid rental listing filters.'
      );
    }

    if (
      availability &&
      ![
        'AVAILABLE',
        'UNAVAILABLE',
        'OUT_OF_STOCK',
        'PARTIAL',
        'FULL',
      ].includes(availability.toUpperCase())
    ) {
      return invalidRequest(
        res,
        'Invalid availability filter.'
      );
    }

    if (
      sort &&
      ![
        'recent',
        'oldest',
        'price_asc',
        'price_desc',
        'title_asc',
      ].includes(sort)
    ) {
      return invalidRequest(
        res,
        'Invalid sort order.'
      );
    }

    if (
      status &&
      ![
        'OPEN_REPORTS',
        'REPORTED',
        'PENDING_REVIEW',
        'BOOKED',
      ].includes(status.toUpperCase()) &&
      !mapStatusFilterToEnum(status)
    ) {
      return invalidRequest(
        res,
        'Invalid rental listing status filter.'
      );
    }

    const reportedRecords =
      await prisma.report.findMany({
        where: {
          entityType: 'RENTAL_LISTING',
          status: {
            in: ['PENDING', 'UNDER_REVIEW'],
          },
        },

        select: {
          id: true,
          entityId: true,
          reasonType: true,
          description: true,
          status: true,
          createdAt: true,

          reporter: {
            select: {
              id: true,
              email: true,
            },
          },
        },

        orderBy: { createdAt: 'desc' },
      });

    const reportedListingIds = [
      ...new Set(
        reportedRecords.map((r) => r.entityId)
      ),
    ];

    const reportsByListing = new Map();

    for (const report of reportedRecords) {
      const list =
        reportsByListing.get(report.entityId) || [];

      list.push(report);
      reportsByListing.set(report.entityId, list);
    }

    const where = {};

    if (status) {
      const upper = String(status).toUpperCase();

      if (
        upper === 'OPEN_REPORTS' ||
        upper === 'REPORTED'
      ) {
        where.id = {
          in: reportedListingIds.length
            ? reportedListingIds
            : [-1],
        };
      } else if (upper === 'PENDING_REVIEW') {
        where.id = { in: [-1] };
      } else if (upper === 'BOOKED') {
        where.status = 'BOOKED';
      } else {
        const mapped = mapStatusFilterToEnum(upper);

        if (!mapped) {
          return res.status(400).json({
            status: 'error',
            message: 'Invalid rental listing status filter.',
          });
        }

        where.status = mapped;
      }
    }

    if (category) {
      where.category = {
        name: String(category),
      };
    }

    if (search && String(search).trim()) {
      const term = String(search).trim();
      const numericTerm = parseDatabaseId(term);

      where.OR = [
        ...(numericTerm !== null
          ? [{ id: numericTerm }]
          : []),

        { title: { contains: term } },
        { description: { contains: term } },

        {
          provider: {
            is: {
              displayName: { contains: term },
            },
          },
        },

        {
          provider: {
            is: {
              user: {
                is: {
                  email: { contains: term },
                },
              },
            },
          },
        },

        {
          provider: {
            is: {
              user: {
                is: {
                  userProfile: {
                    is: {
                      fullName: { contains: term },
                    },
                  },
                },
              },
            },
          },
        },
      ];
    }

    let orderBy = { createdAt: 'desc' };

    if (sort === 'oldest') {
      orderBy = { createdAt: 'asc' };
    } else if (sort === 'price_asc') {
      orderBy = { rentalPrice: 'asc' };
    } else if (sort === 'price_desc') {
      orderBy = { rentalPrice: 'desc' };
    } else if (sort === 'title_asc') {
      orderBy = { title: 'asc' };
    }

    const [allMatching, categories] =
      await Promise.all([
        prisma.rentalListing.findMany({
          where,
          orderBy,

          include: {
            category: {
              select: {
                id: true,
                name: true,
                slug: true,
              },
            },

            images: {
              select: {
                id: true,
                imageUrl: true,
                isPrimary: true,
              },

              orderBy: [
                { isPrimary: 'desc' },
                { id: 'asc' },
              ],
            },

            assets: {
              select: {
                id: true,
                assetIdentifier: true,
                status: true,
                notes: true,
              },

              orderBy: { id: 'asc' },
            },

            vehicleDetail: true,
            equipmentDetail: true,

            provider: {
              select: {
                id: true,
                userId: true,
                displayName: true,
                providerType: true,
                verificationStatus: true,
                overallRating: true,
                totalReviews: true,

                user: {
                  select: {
                    id: true,
                    email: true,
                    contactNumber: true,
                    status: true,

                    userProfile: {
                      select: {
                        fullName: true,
                      },
                    },
                  },
                },
              },
            },
          },
        }),

        prisma.category.findMany({
          where: {
            type: 'RENTAL',
            isActive: true,
          },

          select: {
            id: true,
            name: true,
          },

          orderBy: { name: 'asc' },
        }),
      ]);

    let enriched = allMatching.map((item) =>
      enrichListing(item, reportsByListing)
    );

    if (availability) {
      const avail =
        String(availability).toUpperCase();

      if (avail === 'AVAILABLE') {
        enriched = enriched.filter(
          (item) => item.availableAssets > 0
        );
      } else if (
        avail === 'UNAVAILABLE' ||
        avail === 'OUT_OF_STOCK'
      ) {
        enriched = enriched.filter(
          (item) => item.availableAssets <= 0
        );
      } else if (avail === 'FULL') {
        enriched = enriched.filter(
          (item) =>
            item.totalAssets > 0 &&
            item.availableAssets === item.totalAssets
        );
      } else if (avail === 'PARTIAL') {
        enriched = enriched.filter(
          (item) =>
            item.availableAssets > 0 &&
            item.availableAssets < item.totalAssets
        );
      }
    }

    const total = enriched.length;

    const totalPages = Math.max(
      1,
      Math.ceil(total / limit)
    );

    const safePage = Math.min(page, totalPages);

    const paged = enriched.slice(
      (safePage - 1) * limit,
      safePage * limit
    );

    return res.status(200).json({
      status: 'success',
      results: paged.length,
      total,
      page: safePage,
      limit,
      totalPages,

      data: {
        listings: paged,
        categories,
      },
    });
  } catch (error) {
    console.error(
      'Failed to retrieve admin rental listings:',
      error
    );

    return res.status(500).json({
      status: 'error',
      message: 'Internal server error while fetching rental listings.',
    });
  }
}

// Get specific rental listing
export async function getAdminRentalListingById(
  req,
  res
) {
  try {
    const listingId = parseDatabaseId(req.params.id);

    if (listingId === null) {
      return res.status(400).json({
        status: 'error',
        message: 'Invalid rental listing ID.',
      });
    }

    const [listing, reports] = await Promise.all([
      prisma.rentalListing.findUnique({
        where: { id: listingId },

        include: {
          category: {
            select: {
              id: true,
              name: true,
              slug: true,
            },
          },

          images: {
            select: {
              id: true,
              imageUrl: true,
              isPrimary: true,
            },

            orderBy: [
              { isPrimary: 'desc' },
              { id: 'asc' },
            ],
          },

          assets: {
            select: {
              id: true,
              assetIdentifier: true,
              status: true,
              notes: true,
            },

            orderBy: { id: 'asc' },
          },

          vehicleDetail: true,
          equipmentDetail: true,

          provider: {
            select: {
              id: true,
              userId: true,
              displayName: true,
              providerType: true,
              verificationStatus: true,
              overallRating: true,
              totalReviews: true,

              user: {
                select: {
                  id: true,
                  email: true,
                  contactNumber: true,
                  status: true,

                  userProfile: {
                    select: {
                      fullName: true,
                    },
                  },
                },
              },
            },
          },
        },
      }),

      prisma.report.findMany({
        where: {
          entityType: 'RENTAL_LISTING',
          entityId: listingId,
        },

        select: {
          id: true,
          reasonType: true,
          description: true,
          status: true,
          createdAt: true,

          reporter: {
            select: {
              id: true,
              email: true,
            },
          },
        },

        orderBy: { createdAt: 'desc' },
      }),
    ]);

    if (!listing) {
      return res.status(404).json({
        status: 'error',
        message: 'Rental listing not found.',
      });
    }

    const map = new Map([[listing.id, reports]]);

    return res.status(200).json({
      status: 'success',

      data: {
        listing: enrichListing(listing, map),
      },
    });
  } catch (error) {
    console.error(
      'Failed to retrieve admin rental listing:',
      error
    );

    return res.status(500).json({
      status: 'error',
      message: 'Internal server error while fetching rental listing.',
    });
  }
}

// Update rental listing status
export async function updateAdminRentalListingStatus(
  req,
  res
) {
  try {
    const listingId = parseDatabaseId(req.params.id);

    if (listingId === null) {
      return res.status(400).json({
        status: 'error',
        message: 'Invalid rental listing ID.',
      });
    }

    const mappedStatus = mapStatusFilterToEnum(
      req.body?.status
    );

    if (!mappedStatus) {
      return res.status(400).json({
        status: 'error',
        message: 'Status must be ACTIVE, INACTIVE, or SUSPENDED.',
      });
    }

    const note = parseNote(req.body?.note);

    if (note === null) {
      return invalidRequest(
        res,
        'Admin notes must not exceed 1000 characters.'
      );
    }

    const result = await prisma.$transaction(
      async (tx) => {
        const existing =
          await tx.rentalListing.findUnique({
            where: { id: listingId },

            select: {
              id: true,
              title: true,

              provider: {
                select: { userId: true },
              },
            },
          });

        if (!existing) return null;

        const updated = await tx.rentalListing.update({
          where: { id: listingId },

          data: {
            status: mappedStatus,
          },
        });

        const actionLabel =
          mappedStatus === 'ACTIVE'
            ? 'activated'
            : mappedStatus === 'INACTIVE'
              ? 'set to inactive'
              : 'suspended';

        const notification =
          await tx.notification.create({
            data: {
              recipientId: existing.provider.userId,
              type: 'SYSTEM',

              title:
                `Rental listing ${actionLabel}`,

              content:
                `Your rental listing "${existing.title}" was ${actionLabel} by UniMart administration.${
                  note ? `\nReason: ${note}` : ''
                }`,

              referenceType: 'RENTAL',
              referenceId: existing.id,
            },
          });

        return {
          listing: updated,
          notification,
        };
      }
    );

    if (!result) {
      return res.status(404).json({
        status: 'error',
        message: 'Rental listing not found.',
      });
    }

    req.app
      .get('io')
      ?.to(`user:${result.notification.recipientId}`)
      .emit(
        'notification:new',
        result.notification
      );

    return res.status(200).json({
      status: 'success',
      message: 'Rental listing status updated.',

      data: {
        listing: result.listing,
      },
    });
  } catch (error) {
    console.error(
      'Failed to update admin rental listing status:',
      error
    );

    return res.status(500).json({
      status: 'error',
      message: 'Internal server error while updating rental listing.',
    });
  }
}

// Update multiple rental listing statuses
export async function bulkUpdateAdminRentalListingStatus(
  req,
  res
) {
  try {
    const rawIds = req.body?.ids;

    if (
      !Array.isArray(rawIds) ||
      rawIds.length === 0 ||
      rawIds.length > 100
    ) {
      return res.status(400).json({
        status: 'error',
        message: 'Select between 1 and 100 rental listings.',
      });
    }

    const ids = parseListingIds(rawIds);

    if (ids === null) {
      return invalidRequest(
        res,
        'All rental listing IDs must be valid.'
      );
    }

    const mappedStatus = mapStatusFilterToEnum(
      req.body?.status
    );

    if (!mappedStatus || ids.length === 0) {
      return res.status(400).json({
        status: 'error',
        message: 'Valid IDs and status are required.',
      });
    }

    const note = parseNote(req.body?.note);

    if (note === null) {
      return invalidRequest(
        res,
        'Admin notes must not exceed 1000 characters.'
      );
    }

    const result = await prisma.$transaction(
      async (tx) => {
        const listings =
          await tx.rentalListing.findMany({
            where: {
              id: { in: ids },
            },

            select: {
              id: true,
              title: true,

              provider: {
                select: { userId: true },
              },
            },
          });

        await tx.rentalListing.updateMany({
          where: {
            id: { in: ids },
          },

          data: {
            status: mappedStatus,
          },
        });

        const actionLabel =
          mappedStatus === 'ACTIVE'
            ? 'activated'
            : mappedStatus === 'INACTIVE'
              ? 'set to inactive'
              : 'suspended';

        const notifications = await Promise.all(
          listings.map((item) =>
            tx.notification.create({
              data: {
                recipientId: item.provider.userId,
                type: 'SYSTEM',

                title:
                  `Rental listing ${actionLabel}`,

                content:
                  `Your rental listing "${item.title}" was ${actionLabel} by UniMart administration.${
                    note ? `\nReason: ${note}` : ''
                  }`,

                referenceType: 'RENTAL',
                referenceId: item.id,
              },
            })
          )
        );

        return {
          count: listings.length,
          notifications,
        };
      }
    );

    const io = req.app.get('io');

    if (io) {
      result.notifications.forEach((n) =>
        io.to(`user:${n.recipientId}`).emit(
          'notification:new',
          n
        )
      );
    }

    return res.status(200).json({
      status: 'success',

      message:
        `${result.count} rental listing(s) updated.`,

      data: {
        updatedCount: result.count,
      },
    });
  } catch (error) {
    console.error(
      'Failed to bulk update rental listings:',
      error
    );

    return res.status(500).json({
      status: 'error',
      message: 'Internal server error during bulk update.',
    });
  }
}

// Review a rental listing report
export async function reviewAdminRentalReport(
  req,
  res
) {
  const listingId = parseDatabaseId(req.params.id);

  const reportId = parseDatabaseId(
    req.params.reportId
  );

  const raw =
    typeof req.body?.decision === 'string'
      ? req.body.decision.toUpperCase()
      : '';

  const decision =
    ['APPROVE', 'SUSPEND', 'REMOVE'].includes(raw)
      ? 'approve'
      : raw === 'DISMISS'
        ? 'dismiss'
        : '';

  if (listingId === null) {
    return res.status(400).json({
      status: 'error',
      message: 'Invalid listing ID.',
    });
  }

  try {
    const report = await decideRentalReport({
      id: reportId,
      listingId,
      adminId: req.user?.id,
      decision,
      note: req.body?.note,
    });

    return res.json({
      status: 'success',
      data: { report },
    });
  } catch (error) {
    if (
      [400, 401, 403, 404, 409].includes(
        error.statusCode
      )
    ) {
      return res.status(error.statusCode).json({
        status: 'error',
        message: error.message,
      });
    }

    console.error(
      'Failed to review rental report:',
      error
    );

    return res.status(500).json({
      status: 'error',
      message: 'Failed to review rental report.',
    });
  }
}

// Delete rental listings safely
export async function bulkDeleteAdminRentalListings(
  req,
  res
) {
  try {
    const rawIds = req.body?.ids;

    if (
      !Array.isArray(rawIds) ||
      rawIds.length === 0 ||
      rawIds.length > 100
    ) {
      return res.status(400).json({
        status: 'error',
        message: 'Select between 1 and 100 rental listings to delete.',
      });
    }

<<<<<<< HEAD
    const ids = parseListingIds(rawIds);

    if (ids === null) {
      return invalidRequest(
        res,
        'All rental listing IDs must be valid.'
      );
    }

    const note = parseNote(req.body?.note);

    if (note === null) {
      return invalidRequest(
        res,
        'Admin notes must not exceed 1000 characters.'
      );
    }

    const result = await prisma.$transaction(
      async (tx) => {
        const listings =
          await tx.rentalListing.findMany({
            where: {
              id: { in: ids },
            },

            select: {
              id: true,
              title: true,

              provider: {
                select: { userId: true },
              },
            },
          });

        const listingIds = listings.map(
          (item) => item.id
        );

        // Preserve all booking history.
        // The database foreign key rejects deletion
        // when a listing has existing bookings.
        const deleted =
          await tx.rentalListing.deleteMany({
            where: {
              id: { in: listingIds },
            },
          });

        if (deleted.count !== listings.length) {
          throw Object.assign(
            new Error(
              'Rental listings changed. Please retry.'
            ),
            { statusCode: 409 }
          );
        }

        const notifications = listings.map(
          (item) => ({
            recipientId: item.provider.userId,
            type: 'SYSTEM',
            title: 'Rental listing removed',

            content:
              `Your rental listing "${item.title}" was removed by UniMart administration.${
                note ? '\nReason: ' + note : ''
              }`,

            referenceType: 'ADMIN_NOTICE',
          })
        );

        if (notifications.length) {
          await tx.notification.createMany({
            data: notifications,
          });
        }

        return {
          count: deleted.count,

          recipients: [
            ...new Set(
              notifications.map(
                (n) => n.recipientId
              )
            ),
          ],
        };
      },

      {
        timeout: 20000,
        maxWait: 5000,
      }
    );
=======
    const result = await prisma.$transaction(async (tx) => {
      const listings = await tx.rentalListing.findMany({
        where: { id: { in: ids } },
        select: { id: true, title: true, provider: { select: { userId: true } } },
      });
      const listingIds = listings.map(item => item.id);
      await tx.rentalBooking.deleteMany({ where: { rentalListingId: { in: listingIds } } });
      const deleted = await tx.rentalListing.deleteMany({ where: { id: { in: listingIds } } });
      if (deleted.count !== listings.length) throw new Error('Rental listings changed. Please retry.');

      const notifications = listings.map(item => ({
        recipientId: item.provider.userId,
        type: 'SYSTEM',
        title: 'Rental listing removed',
        content: `Your rental listing "${item.title}" was removed by UniMart administration.${note ? '\nReason: ' + note : ''}`,
        referenceType: 'ADMIN_NOTICE',
      }));
      if (notifications.length) await tx.notification.createMany({ data: notifications });
      return { count: deleted.count, recipients: [...new Set(notifications.map(n => n.recipientId))] };
    }, { timeout: 20000, maxWait: 5000 });
>>>>>>> 90e82ccaca04e6bd724314e4386711fb62a3498b

    const io = req.app.get('io');

    if (io) {
<<<<<<< HEAD
      result.recipients.forEach((id) =>
        io.to(`user:${id}`).emit(
          'notifications:changed'
        )
      );
=======
      result.recipients.forEach(id => io.to(`user:${id}`).emit('notifications:changed'));
>>>>>>> 90e82ccaca04e6bd724314e4386711fb62a3498b
    }

    return res.status(200).json({
      status: 'success',

      message:
        `${result.count} rental listing(s) deleted.`,

      data: {
        deletedCount: result.count,
      },
    });
  } catch (error) {
    if (
      error.code === 'P2003' ||
      error.statusCode === 409
    ) {
      return res.status(409).json({
        status: 'error',

        message:
          error.code === 'P2003'
            ? 'Cannot delete rental listings with linked records, including booking history. Suspend them instead.'
            : 'Rental listings changed. Please retry.',
      });
    }

    console.error(
      'Failed to bulk delete rental listings:',
      error
    );

    return res.status(500).json({
      status: 'error',
      message: 'Internal server error while deleting rental listings.',
    });
  }
}