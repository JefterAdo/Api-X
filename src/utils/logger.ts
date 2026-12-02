type LogLevel = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR';

const LOG_DEBUG_ENABLED = process.env.LOG_LEVEL?.toLowerCase() === 'debug';

function emit(level: LogLevel, message: string, meta?: Record<string, unknown>): void {
    const ts = new Date().toISOString();
    const suffix = meta && Object.keys(meta).length > 0 ? ` ${JSON.stringify(meta)}` : '';
    const line = `[${ts}] [${level}] ${message}${suffix}`;

    if (level === 'ERROR') {
        console.error(line);
    } else if (level === 'WARN') {
        console.warn(line);
    } else {
        console.log(line);
    }
}

export const logger = {
    debug(message: string, meta?: Record<string, unknown>): void {
        if (LOG_DEBUG_ENABLED) {
            emit('DEBUG', message, meta);
        }
    },
    info(message: string, meta?: Record<string, unknown>): void {
        emit('INFO', message, meta);
    },
    warning(message: string, meta?: Record<string, unknown>): void {
        emit('WARN', message, meta);
    },
    error(message: string, meta?: Record<string, unknown>): void {
        emit('ERROR', message, meta);
    },
};
