import axios from 'axios';
import { useAuthStore } from '../store/useAuthStore';

const api = axios.create({
    baseURL: import.meta.env.VITE_API_BASE_URL || 'http://127.0.0.1:8000/api',
});

api.interceptors.request.use((config) => {
    const token = useAuthStore.getState().token || localStorage.getItem('token');
    if (token) {
        config.headers.Authorization = `Bearer ${token}`;
    }
    return config;
});

api.interceptors.response.use(
    (response) => {
        const data = response.data;
        if (
            data !== null &&
            typeof data === 'object' &&
            !Array.isArray(data) &&
            Array.isArray(data.results) &&
            'count' in data
        ) {
            const results = data.results;
            // Attach DRF pagination metadata as custom properties on the array object
            Object.defineProperties(results, {
                count: { value: data.count, writable: true, enumerable: false },
                next: { value: data.next, writable: true, enumerable: false },
                previous: { value: data.previous, writable: true, enumerable: false },
                locked_count: { value: data.locked_count ?? 0, writable: true, enumerable: false },
                access_limit: { value: data.access_limit ?? -1, writable: true, enumerable: false },
                has_full_access: { value: data.has_full_access ?? true, writable: true, enumerable: false }
            });
            response.data = results;
        }
        return response;
    },
    async (error) => {
        const originalRequest = error.config;
        if (error.response && error.response.status === 401 && !originalRequest._retry) {
            const url = originalRequest?.url || '';
            const isAuthEndpoint = url.includes('/auth/login/') ||
                                   url.includes('/auth/google/') ||
                                   url.includes('/auth/register/') ||
                                   url.includes('/auth/forgot-password/');
            const refreshToken = localStorage.getItem('refresh_token');
            if (!isAuthEndpoint && refreshToken) {
                originalRequest._retry = true;
                try {
                    const refreshResp = await axios.post(
                        `${api.defaults.baseURL || ''}/auth/login/refresh/`,
                        { refresh: refreshToken }
                    );
                    const newAccess = refreshResp.data?.access;
                    if (newAccess) {
                        localStorage.setItem('token', newAccess);
                        useAuthStore.setState({ token: newAccess });
                        originalRequest.headers = originalRequest.headers || {};
                        originalRequest.headers.Authorization = `Bearer ${newAccess}`;
                        return api(originalRequest);
                    }
                } catch (refreshErr) {
                    console.warn("Token refresh attempt failed:", refreshErr);
                    localStorage.removeItem('token');
                    localStorage.removeItem('refresh_token');
                    useAuthStore.setState({ token: null, user: null });
                }
            } else if (!isAuthEndpoint) {
                console.warn("Unauthorized request detected (401). Please re-login.");
            }
        }
        return Promise.reject(error);
    }
);

export default api;
