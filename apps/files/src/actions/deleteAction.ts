/*!
 * SPDX-FileCopyrightText: 2023 Nextcloud GmbH and Nextcloud contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { IFileAction } from '@nextcloud/files'
import type { TriggeredActionContext } from '../utils/actionUtils.ts'

import CloseSvg from '@mdi/svg/svg/close.svg?raw'
import NetworkOffSvg from '@mdi/svg/svg/network-off.svg?raw'
import TrashCanSvg from '@mdi/svg/svg/trash-can-outline.svg?raw'
import { isAxiosError } from '@nextcloud/axios'
import { Permission } from '@nextcloud/files'
import { loadState } from '@nextcloud/initial-state'
import { t } from '@nextcloud/l10n'
import PQueue from 'p-queue'
import { logger } from '../utils/logger.ts'
import { askConfirmation, canDisconnectOnly, canUnshareOnly, deleteNode, displayName, shouldAskForConfirmation } from './deleteUtils.ts'

// TODO: once the files app is migrated to the new frontend use the import instead:
// import { TRASHBIN_VIEW_ID } from '../../../files_trashbin/src/files_views/trashbinView.ts'
const TRASHBIN_VIEW_ID = 'trashbin'

const queue = new PQueue({ concurrency: 5 })

export const ACTION_DELETE = 'delete'

// NMC customisation (NMC-6451):
// Retry transient file locks during bulk deletion in the trashbin.
const DELETE_RETRY_DELAYS = [500, 1000]
const DELETE_RETRY_JITTER = 250

/**
 * Delete a node with bounded retries for transient WebDAV file locks.
 *
 * Retries remain within the existing queue task to avoid increasing
 * the number of concurrent deletion requests.
 *
 * @param node - The node to delete
 */
async function deleteNodeWithRetry(node: Parameters<typeof deleteNode>[0]): Promise<void> {
	for (const [retry, baseDelay] of DELETE_RETRY_DELAYS.entries()) {
		try {
			await deleteNode(node)
			return
		} catch (error) {
			// Only retry transient WebDAV file locks.
			if (!isAxiosError(error) || error.response?.status !== 423) {
				throw error
			}

			// Apply exponential backoff with jitter to avoid
			// triggering multiple retries at exactly the same time.
			const delay = baseDelay
				+ Math.floor(Math.random() * DELETE_RETRY_JITTER)

			logger.debug('Retrying deletion after temporary file lock', {
				fileId: node.fileid,
				status: error.response.status,
				retry: retry + 1,
				maxRetries: DELETE_RETRY_DELAYS.length,
				delay,
			})

			await new Promise<void>((resolve) => {
				setTimeout(resolve, delay)
			})
		}
	}

	// Final attempt. Propagate any remaining error to the caller.
	await deleteNode(node)
}

export const action: IFileAction = {
	id: ACTION_DELETE,
	displayName,
	iconSvgInline: ({ nodes }) => {
		if (canUnshareOnly(nodes)) {
			return CloseSvg
		}

		if (canDisconnectOnly(nodes)) {
			return NetworkOffSvg
		}

		return TrashCanSvg
	},

	enabled({ nodes, view }) {
		if (view.id === TRASHBIN_VIEW_ID) {
			const config = loadState('files_trashbin', 'config', { allow_delete: true })
			if (config.allow_delete === false) {
				return false
			}
		}

		return nodes.length > 0 && nodes
			.map((node) => node.permissions)
			.every((permission) => (permission & Permission.DELETE) !== 0)
	},

	async exec({ nodes, view, trigger }: TriggeredActionContext) {
		try {
			let confirm = true

			// Deleting via the hotkey is easy to trigger by accident, so always confirm it
			if (shouldAskForConfirmation() || trigger === 'hotkey') {
				confirm = await askConfirmation([nodes[0]], view)
			}

			// If the user cancels the deletion, we don't want to do anything
			if (confirm === false) {
				return null
			}

			await deleteNode(nodes[0])

			return true
		} catch (error) {
			logger.error('Error while deleting a file', { error, source: nodes[0].source, node: nodes[0] })
			return false
		}
	},

	async execBatch({ nodes, view }) {
		let confirm = true

		if (shouldAskForConfirmation()) {
			confirm = await askConfirmation(nodes, view)
		} else if (nodes.length >= 5 && !canUnshareOnly(nodes) && !canDisconnectOnly(nodes)) {
			confirm = await askConfirmation(nodes, view)
		}

		// If the user cancels the deletion, we don't want to do anything
		if (confirm === false) {
			return nodes.map(() => null)
		}

		// NMC customisation (NMC-6451):
		// Only retry bulk deletion operations in the trashbin.
		const deleteWithRetry = view.id === TRASHBIN_VIEW_ID

		// Map each node to a queued deletion task.
		// Retries occupy the same queue slot as the original request.
		const promises = nodes.map((node) => queue.add(async (): Promise<boolean> => {
			try {
				if (deleteWithRetry) {
					await deleteNodeWithRetry(node)
				} else {
					await deleteNode(node)
				}

				return true
			} catch (error) {
				logger.error('Error while deleting a file', { error, source: node.source, node })
				return false
			}
		}).then((result) => result === true))

		return Promise.all(promises)
	},

	destructive: true,
	order: 100,

	hotkey: {
		description: t('files', 'Delete'),
		key: 'Delete',
	},
}
